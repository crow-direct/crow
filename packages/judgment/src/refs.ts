import { createHash, createHmac } from 'node:crypto';
import type { Intaken } from './intake.js';
import type { MimeType } from '@holdback/core';
import { isPointer, resolve } from './checks/signature-valid.js';
import { hasRepeatedKey } from './json-keys.js';
import { normalizeText } from './normalize.js';
import { LINE_BREAK } from './prompt.js';

export const ANCHOR_TAG = 'holdback/judgment/anchor/v1';

export type WorkView = { kind: 'json'; document: unknown } | { kind: 'lines'; count: number } | { kind: 'none' };
export const NO_REFS: WorkView = { kind: 'none' };

const LINE_REF = /^L([1-9][0-9]{0,9})$/;
const LONE_SURROGATE = /\p{Cs}/u;

export function judgedText(plaintext: Uint8Array): string {
  return normalizeText(new TextDecoder('utf-8').decode(plaintext)).text;
}

function judgedJson(text: string): { document: unknown } | undefined {
  let document: unknown;
  try {
    document = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  return hasRepeatedKey(text) ? undefined : { document };
}

export function workView(intake: Pick<Intaken, 'data' | 'mime'>): WorkView {
  const text = intake.data.reveal();
  if (intake.mime === 'application/json') {
    const j = judgedJson(text);
    return j ? { kind: 'json', document: j.document } : NO_REFS;
  }
  return { kind: 'lines', count: text.split(LINE_BREAK).length };
}

export function resolves(work: WorkView, locator: unknown): locator is string {
  if (typeof locator !== 'string' || LONE_SURROGATE.test(locator)) return false;
  if (work.kind === 'json') return isPointer(locator) && resolve(work.document, locator) !== undefined;
  if (work.kind === 'lines') {
    const m = LINE_REF.exec(locator);
    return m !== null && Number(m[1]) <= work.count;
  }
  return false;
}

export function anchorKey(plaintext: Uint8Array): Uint8Array {
  return new Uint8Array(createHash('sha256').update(ANCHOR_TAG, 'utf8').update(plaintext).digest());
}

export function anchorOf(key: Uint8Array, locator: string): string {
  return createHmac('sha256', key).update(locator, 'utf8').digest('hex').slice(0, 16);
}

const BOM = new Uint8Array([0xef, 0xbb, 0xbf]);

export function plaintextBytes(intake: Pick<Intaken, 'raw' | 'record'>): Uint8Array {
  const text = new TextEncoder().encode(intake.raw.reveal());
  if (intake.record.bytes !== text.length + BOM.length) return text;
  const out = new Uint8Array(intake.record.bytes);
  out.set(BOM);
  out.set(text, BOM.length);
  return out;
}

const escapeToken = (k: string) => k.replaceAll('~', '~0').replaceAll('/', '~1');

export function anchorIndex(plaintext: Uint8Array, mime: MimeType): Map<string, string> {
  const key = anchorKey(plaintext);
  const out = new Map<string, string>();
  const text = judgedText(plaintext);
  if (mime !== 'application/json') {
    const n = text.split(LINE_BREAK).length;
    for (let i = 1; i <= n; i++) out.set(anchorOf(key, `L${i}`), `L${i}`);
    return out;
  }
  const j = judgedJson(text);
  if (!j) return out;
  const stack: Array<[unknown, string]> = [[j.document, '']];
  while (stack.length) {
    const [v, at] = stack.pop()!;
    if (!LONE_SURROGATE.test(at)) out.set(anchorOf(key, at), at);
    if (Array.isArray(v)) v.forEach((x, i) => stack.push([x, `${at}/${i}`]));
    else if (v !== null && typeof v === 'object') for (const [k, x] of Object.entries(v)) stack.push([x, `${at}/${escapeToken(k)}`]);
  }
  return out;
}
