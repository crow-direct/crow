import { hasRepeatedKey } from '../json-keys.js';
import type { JudgmentCheck } from '../terms.js';
import { StepBudget } from './safe-regex.js';
import {
  ALGORITHMS,
  SIGNATURE_LIMITS as MAX,
  fingerprint,
  isStrictDer,
  keyShapeOk,
  pemPublicKey,
  strictBase64,
  verifySignature,
} from './signature.js';

type SignatureCheck = Extract<JudgmentCheck, { type: 'signature_valid' }>;
export type SignatureOutcome = { passed: boolean; detail?: string };
const UNREADABLE = { repeated: 'repeats a key, so it has more than one reading', tooLarge: 'holds a number too large to read exactly' } as const;
type Unreadable = { [K in keyof typeof UNREADABLE]?: true };
export type ParsedDelivery = { ok: true; value: unknown } | ({ ok: false } & Unreadable);
export type JsonSource = 'delivery' | 'reference file' | 'signed message';
export interface Readings {
  json: () => ParsedDelivery;
  exact: () => ParsedDelivery;
}

export function unread(parsed: Unreadable, otherwise: string, source: JsonSource = 'delivery'): string {
  for (const reason of Object.keys(UNREADABLE) as (keyof typeof UNREADABLE)[]) if (parsed[reason]) return `the ${source} ${UNREADABLE[reason]}`;
  return otherwise;
}
export const REPEATED_KEY = unread({ repeated: true }, '');
export const NUMBER_TOO_LARGE = unread({ tooLarge: true }, '');

export const SIGNATURE_WORK = { perVerification: 200_000, perComparedValue: 1 } as const;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function hasShape(value: unknown, required: string[], optional: string[] = []): value is Record<string, unknown> {
  if (!isObject(value)) return false;
  const keys = Object.keys(value);
  return required.every((k) => keys.includes(k)) && keys.every((k) => required.includes(k) || optional.includes(k));
}

const codePoints = (s: string): number => {
  let n = s.length;
  for (let i = 0; i < s.length - 1; i++) {
    const c = s.charCodeAt(i);
    const d = s.charCodeAt(i + 1);
    if (c >= 0xd800 && c <= 0xdbff && d >= 0xdc00 && d <= 0xdfff) {
      n--;
      i++;
    }
  }
  return n;
};
export const isPointer = (p: unknown): p is string => typeof p === 'string' && p.length <= 2 * MAX.pointer && codePoints(p) <= MAX.pointer && /^(\/([^~/]|~[01])*)*$/.test(p);

export function validateSignatureCheck(check: unknown): string | undefined {
  if (!hasShape(check, ['id', 'type', 'required', 'alg', 'publicKey', 'message', 'signature'])) return 'signature_valid needs exactly id, type, required, alg, publicKey, message and signature';
  const { id, alg, publicKey, message, signature } = check;
  if (typeof id !== 'string' || !/^[a-z0-9_-]{1,40}$/.test(id) || typeof check.required !== 'boolean' || check.type !== 'signature_valid') return 'id, type or required is malformed';
  if (typeof alg !== 'string' || !Object.hasOwn(ALGORITHMS, alg)) return 'alg must be ecdsa-p256-sha256 or ed25519';
  if (!hasShape(publicKey, ['pointer', 'format', 'spkiSha256'])) return 'publicKey needs exactly pointer, format and spkiSha256';
  if (!hasShape(message, ['pointer', 'encoding'], ['jsonEquals'])) return 'message needs pointer and encoding, and may have jsonEquals';
  if (!hasShape(signature, ['pointer', 'encoding', 'format'])) return 'signature needs exactly pointer, encoding and format';
  for (const [name, p] of [['publicKey.pointer', publicKey.pointer], ['message.pointer', message.pointer], ['message.jsonEquals', message.jsonEquals === undefined ? '' : message.jsonEquals], ['signature.pointer', signature.pointer]] as const) {
    if (!isPointer(p)) return `${name} must be an RFC 6901 JSON pointer of at most ${MAX.pointer} characters`;
  }
  if (publicKey.format !== 'spki-pem' && publicKey.format !== 'spki-base64') return 'publicKey.format must be spki-pem or spki-base64';
  if (typeof publicKey.spkiSha256 !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(publicKey.spkiSha256)) return 'publicKey.spkiSha256 must be sha256: and 64 lowercase hex characters';
  if (message.encoding !== 'utf8' && message.encoding !== 'base64') return 'message.encoding must be utf8 or base64';
  if (signature.encoding !== 'base64') return 'signature.encoding must be base64';
  if (!(ALGORITHMS[alg as keyof typeof ALGORITHMS].signatureFormats as readonly unknown[]).includes(signature.format)) return `signature.format ${typeof signature.format === 'string' ? signature.format.slice(0, 20) : ''} is not accepted for ${alg}`;
  return undefined;
}

export function resolve(document: unknown, pointer: string): { value: unknown } | undefined {
  let value = document;
  for (const token of pointer.split('/').slice(1)) {
    const key = token.replaceAll('~1', '/').replaceAll('~0', '~');
    if (Array.isArray(value)) {
      if (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length) return undefined;
    } else if (!isObject(value) || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return { value };
}

function jsonEqual(left: unknown, right: unknown, budget: StepBudget): boolean {
  const pending: [unknown, unknown][] = [[left, right]];
  while (pending.length > 0) {
    const [a, b] = pending.pop()!;
    budget.spend(SIGNATURE_WORK.perComparedValue);
    if (Array.isArray(a)) {
      if (!Array.isArray(b) || a.length !== b.length) return false;
      a.forEach((item, i) => pending.push([item, b[i]]));
    } else if (isObject(a)) {
      if (!isObject(b)) return false;
      const keys = Object.keys(a);
      if (keys.length !== Object.keys(b).length || !keys.every((k) => Object.hasOwn(b, k))) return false;
      for (const k of keys) pending.push([a[k], b[k]]);
    } else if (a !== b) return false;
  }
  return true;
}

function holdsUnsafeNumber(document: unknown): boolean {
  const pending: unknown[] = [document];
  while (pending.length > 0) {
    const v = pending.pop();
    if (typeof v === 'number') {
      if (!(Math.abs(v) <= Number.MAX_SAFE_INTEGER)) return true;
    } else if (Array.isArray(v)) {
      for (const item of v) pending.push(item);
    } else if (isObject(v)) {
      for (const item of Object.values(v)) pending.push(item);
    }
  }
  return false;
}

export function jsonDelivery(text: string): ParsedDelivery {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false };
  }
  return hasRepeatedKey(text) ? { ok: false, repeated: true } : { ok: true, value };
}

export const exactNumbers = (parsed: ParsedDelivery): ParsedDelivery => (parsed.ok && holdsUnsafeNumber(parsed.value) ? { ok: false, tooLarge: true } : parsed);

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const fail = (detail: string): SignatureOutcome => ({ passed: false, detail });

const readingsOf = (text: string): Readings => ({ json: () => jsonDelivery(text), exact: () => exactNumbers(jsonDelivery(text)) });

function signedJson(message: Uint8Array): ParsedDelivery {
  try {
    return exactNumbers(jsonDelivery(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(message)));
  } catch {
    return { ok: false };
  }
}

export function evaluateSignatureValid(check: SignatureCheck, delivered: string | Readings, budget: StepBudget): SignatureOutcome {
  const invalid = validateSignatureCheck(check);
  if (invalid) return fail(`check invalid: ${invalid}`);
  const readings = typeof delivered === 'string' ? readingsOf(delivered) : delivered;
  const parsed = check.message.jsonEquals === undefined ? readings.json() : readings.exact();
  if (!parsed.ok) return fail(unread(parsed, 'not a JSON document'));
  const document = parsed.value;

  const strings = {} as Record<'publicKey' | 'message' | 'signature', string>;
  for (const name of ['publicKey', 'message', 'signature'] as const) {
    const found = resolve(document, check[name].pointer);
    if (!found) return fail(`${name}: nothing at the pointer`);
    if (typeof found.value !== 'string') return fail(`${name}: not a string`);
    if (name !== 'message' && found.value.length > MAX[name]) return fail(`${name}: too long`);
    strings[name] = found.value;
  }

  const pem = check.publicKey.format === 'spki-pem';
  const spki = pem ? pemPublicKey(strings.publicKey) : strictBase64(strings.publicKey);
  if (!spki) return fail(pem ? 'publicKey: not a PEM public key' : 'publicKey: not valid base64');
  if (fingerprint(spki) !== check.publicKey.spkiSha256) return fail('publicKey: fingerprint differs from the terms');
  if (!keyShapeOk(check.alg, spki)) return fail(ALGORITHMS[check.alg].wrongKey);

  const signature = strictBase64(strings.signature);
  if (!signature) return fail('signature: not valid base64');
  const { format } = check.signature;
  if (format === 'der' ? signature.length > MAX.derBytes : signature.length !== MAX.rawBytes) return fail('signature: wrong length');

  let message: Uint8Array;
  let prepaid = 0;
  if (check.message.encoding === 'utf8') {
    prepaid = strings.message.length;
    budget.spend(prepaid);
    if (LONE_SURROGATE.test(strings.message)) return fail('message: not well-formed text');
    message = new TextEncoder().encode(strings.message);
  } else {
    budget.spend((strings.message.length / 4) * 3);
    const decoded = strictBase64(strings.message);
    if (!decoded) return fail('message: not valid base64');
    message = decoded;
  }

  if (format === 'der' && !isStrictDer(signature)) return fail('signature: not valid DER');
  budget.spend(message.length - prepaid + SIGNATURE_WORK.perVerification);
  if (!verifySignature(check.alg, spki, message, signature, format)) return fail('signature does not verify');

  if (check.message.jsonEquals !== undefined) {
    const signed = signedJson(message);
    if (!signed.ok) return fail(`message: ${signed.tooLarge ? UNREADABLE.tooLarge : unread(signed, 'not JSON', 'signed message')}`);
    const named = resolve(document, check.message.jsonEquals);
    if (!named || !jsonEqual(signed.value, named.value, budget)) return fail('message: differs from the value at jsonEquals');
  }
  return { passed: true };
}
