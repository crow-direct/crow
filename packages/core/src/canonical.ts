import { keccak256, stringToBytes } from 'viem';
import type { Hex32 } from './types.js';

const LONE_SURROGATE = /\p{Cs}/u;

function str(s: string): string {
  if (LONE_SURROGATE.test(s)) throw new TypeError('canonical JSON: lone surrogate in string');
  return JSON.stringify(s);
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') return str(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`canonical JSON: non-finite number ${value}`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const entries = Object.entries(value as Record<string, unknown>);
    for (const [k, v] of entries) if (v === undefined) throw new TypeError(`canonical JSON: undefined at key ${k}`);
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${str(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  throw new TypeError(`canonical JSON: unsupported ${typeof value}`);
}

export function canonicalKeccak(value: unknown): Hex32 {
  return keccak256(stringToBytes(canonicalJson(value)));
}

export const policyHash = (policy: object): Hex32 => canonicalKeccak(policy);

export const rulebookHash = (rulebook: object): Hex32 => canonicalKeccak(rulebook);
