import type { Result } from '@holdback/core';
import type { StepBudget } from './safe-regex.js';
import { hasShape, isPointer, resolve, unread, type ParsedDelivery } from './signature-valid.js';
import { chargeChars } from './cost.js';
import { cellAt, cellText, type Table } from './table.js';

export type Series = { pointer: string } | { column: string };

export const SERIES_LIMITS = { column: 128, series: 32, waypoints: 1024 } as const;
export const DATA_WORK = { perEntry: 1, perComparison: 1, perSeries: 1 } as const;

export interface Sources {
  table: () => Result<Table, string>;
  json: () => ParsedDelivery;
}
export type DataOutcome = { passed: boolean; detail?: string };
export type Read<T> = { ok: true; value: T } | { ok: false; detail: string };

export const isSafeInt = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n);
export const isStep = (n: unknown): n is number => isSafeInt(n) && n >= 0;

export function validateSeries(s: unknown, name: string, pointers = false): string | undefined {
  if (hasShape(s, ['pointer'])) return isPointer(s.pointer) ? undefined : `${name}.pointer must be an RFC 6901 JSON pointer of at most 512 characters`;
  if (pointers) return `${name} must be exactly { pointer }`;
  if (hasShape(s, ['column'])) return typeof s.column === 'string' && s.column.length <= 2 * SERIES_LIMITS.column && [...s.column].length <= SERIES_LIMITS.column ? undefined : `${name}.column must be a string of at most ${SERIES_LIMITS.column} characters`;
  return `${name} must be exactly { pointer } or { column }`;
}

export function readArray(pointer: string, label: string, json: () => ParsedDelivery, budget: StepBudget): Read<readonly unknown[]> {
  budget.spend(DATA_WORK.perSeries);
  chargeChars(budget, pointer.length);
  const parsed = json();
  if (!parsed.ok) return { ok: false, detail: unread(parsed, 'not a JSON document') };
  const found = resolve(parsed.value, pointer);
  if (!found) return { ok: false, detail: `${label}: nothing at the pointer` };
  if (!Array.isArray(found.value)) return { ok: false, detail: `${label}: not an array` };
  return { ok: true, value: found.value };
}

const INTEGER_TEXT = /^(0|-?[1-9][0-9]{0,15})$/;

export function readIntegers(s: Series, label: string, src: Sources, budget: StepBudget): Read<number[]> {
  if ('pointer' in s) {
    const arr = readArray(s.pointer, label, src.json, budget);
    if (!arr.ok) return arr;
    budget.spend(arr.value.length * DATA_WORK.perEntry);
    const out: number[] = new Array<number>(arr.value.length);
    for (let i = 0; i < arr.value.length; i++) {
      const v = arr.value[i];
      if (!isSafeInt(v)) return { ok: false, detail: `${label}: row ${i + 1} is not an integer` };
      out[i] = v + 0;
    }
    return { ok: true, value: out };
  }
  const t = src.table();
  if (!t.ok) return { ok: false, detail: t.error };
  const { columns, rows } = t.value;
  budget.spend(DATA_WORK.perSeries + columns.length);
  const col = columns.indexOf(s.column);
  if (col < 0) return { ok: false, detail: `${label}: column not found` };
  if (columns.lastIndexOf(s.column) !== col) return { ok: false, detail: `${label}: the column name appears twice` };
  budget.spend(rows * DATA_WORK.perEntry);
  const out: number[] = new Array<number>(rows);
  for (let i = 0; i < rows; i++) {
    const text = cellText(cellAt(t.value, i, col));
    const v = text !== null && text.length <= 17 && INTEGER_TEXT.test(text) ? Number(text) : NaN;
    if (!isSafeInt(v)) return { ok: false, detail: `${label}: row ${i + 1} is not an integer` };
    out[i] = v;
  }
  return { ok: true, value: out };
}
