import { vendorNamed } from './gate.ts';
import type { Rules, Task } from './rules.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export type Parsed =
  | { ok: true; task: Task; scope: Record<string, J>; budget?: bigint; deliverBy?: number; purpose?: string; otherSeller?: string }
  | { ok: false; why: string };

const HEAD = /^\s*(?:<@[A-Z0-9]+>\s*|@[^\s:]+\s+)?buy\s*$/i;
const KEY = /^([a-z][a-z0-9_-]{0,40})\s*:\s*(.*)$/;
const UNITS: Record<string, number> = { minute: 60, minutes: 60, hour: 3600, hours: 3600, day: 86400, days: 86400 };
const BASE = new Set(['task', 'budget', 'by', 'purpose', 'seller']);

const lines = (text: string) => text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);

export function isStructured(text: string): boolean {
  const first = lines(text)[0];
  return first !== undefined && HEAD.test(first);
}

export function parseRequest(text: string, rules: Rules, nowSec: number): Parsed {
  const all = lines(text);
  if (!all[0] || !HEAD.test(all[0])) return { ok: false, why: 'the first line is not "buy"' };
  const got = new Map<string, string>();
  for (const [i, l] of all.slice(1).entries()) {
    const m = KEY.exec(l);
    if (!m) return { ok: false, why: `line ${i + 2} is not "key: value"` };
    const key = m[1]!.toLowerCase();
    if (got.has(key)) return { ok: false, why: `the line ${key} appears twice` };
    got.set(key, m[2]!.trim());
  }
  const taskId = got.get('task');
  if (!taskId) return { ok: false, why: `the line task is missing; approved tasks: ${rules.tasks.map((t) => t.id).join(', ')}` };
  const task = rules.tasks.find((t) => t.id === taskId);
  if (!task) return { ok: false, why: `task ${taskId.slice(0, 60)} is not an approved task; approved tasks: ${rules.tasks.map((t) => t.id).join(', ')}` };
  for (const k of got.keys()) if (!BASE.has(k) && !Object.hasOwn(task.scope, k)) return { ok: false, why: `the line ${k} is not a field of the task ${task.id}; its fields: ${Object.keys(task.scope).join(', ') || 'none'}` };
  const seller = got.get('seller');
  const scope: Record<string, J> = {};
  for (const [k, f] of Object.entries(task.scope)) {
    const v = got.get(k);
    if (v === undefined) return { ok: false, why: `the line ${k} is missing for the task ${task.id}` };
    if (f.type === 'integer') {
      if (!/^\d{1,12}$/.test(v)) return { ok: false, why: `${k} is not a whole number` };
      scope[k] = Number(v);
    } else scope[k] = v;
  }
  const out: Parsed = { ok: true, task, scope };
  if (seller !== undefined && vendorNamed(seller, rules) !== task.vendor) out.otherSeller = seller.replace(/[^\x20-\x7e]/g, '?').slice(0, 60);
  const budget = got.get('budget');
  if (budget !== undefined) {
    const m = /^(\d{1,12})(?:\.(\d{1,6}))?\s*t?usdc$/i.exec(budget);
    if (!m) return { ok: false, why: 'budget is not an amount such as "25 tUSDC"' };
    out.budget = BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? '').padEnd(6, '0') || '0');
  }
  const by = got.get('by');
  if (by !== undefined) {
    const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?Z$/.test(by) ? Date.parse(by) / 1000 : NaN;
    const w = /^within\s+(\d{1,4})\s+(minutes?|hours?|days?)$/i.exec(by);
    const at = Number.isFinite(iso) ? iso : w ? nowSec + Number(w[1]) * UNITS[w[2]!.toLowerCase()]! : NaN;
    if (!Number.isFinite(at)) return { ok: false, why: 'by is not a time such as "2026-12-03T23:59Z" or "within 2 hours"' };
    out.deliverBy = at;
  }
  const purpose = got.get('purpose');
  if (purpose !== undefined) out.purpose = purpose.slice(0, 300);
  return out;
}
