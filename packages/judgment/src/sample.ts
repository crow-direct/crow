import { bytesToBigInt, concat, keccak256, numberToBytes, stringToBytes, toBytes } from 'viem';
import type { Hex32 } from '@holdback/core';

export const SAMPLE_VERSION = 'sample-1';
export const SAMPLE_HEAD = 20;
export const SAMPLE_TAIL = 20;
export const MIN_SAMPLED_ROWS = 100;

export function seededIndex(seed: Hex32, label: string, i: number, range: number): number {
  if (!Number.isSafeInteger(range) || range <= 0) throw new RangeError('range must be a positive integer');
  const h = keccak256(concat([toBytes(seed), stringToBytes(label), numberToBytes(BigInt(i), { size: 8 })]));
  return Number(bytesToBigInt(toBytes(h)) % BigInt(range));
}

export function csvRecords(text: string): string[] | null {
  const out: string[] = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 34) quoted = !quoted;
    else if (!quoted && (c === 10 || c === 13)) {
      out.push(text.slice(start, i));
      if (c === 13 && text.charCodeAt(i + 1) === 10) i++;
      start = i + 1;
    }
  }
  if (quoted) return null;
  if (start < text.length) out.push(text.slice(start));
  return out;
}

export interface CsvSample {
  records: string[];
  head: number;
  tail: number;
  random: number;
  totalRows: number;
}

export function sampleCsv(records: readonly string[], maxChars: number, seed: Hex32): CsvSample | null {
  if (records.length === 0) return null;
  const cost = (k: number) => records[k]!.length + 1;
  for (let k = 0; k < records.length; k++) if (cost(k) * MIN_SAMPLED_ROWS > maxChars) return null;
  let used = cost(0);
  const n = records.length - 1;
  const chosen = new Set<number>();
  const take = (k: number): boolean => {
    if (used + cost(k) > maxChars) return false;
    used += cost(k);
    chosen.add(k);
    return true;
  };
  let head = 0;
  for (let k = 1; k <= Math.min(SAMPLE_HEAD, n) && take(k); k++) head++;
  let tail = 0;
  for (let k = n; k > n - Math.min(SAMPLE_TAIL, n - head) && take(k); k--) tail++;
  const middle: number[] = [];
  for (let k = 1 + head; k <= n - tail; k++) middle.push(k);
  let random = 0;
  for (let i = 0; i < middle.length; i++) {
    const j = i + seededIndex(seed, SAMPLE_VERSION, i, middle.length - i);
    [middle[i], middle[j]] = [middle[j]!, middle[i]!];
    if (!take(middle[i]!)) break;
    random++;
  }
  const order = [...chosen].sort((a, b) => a - b);
  return { records: [records[0]!, ...order.map((k) => records[k]!)], head, tail, random, totalRows: n };
}
