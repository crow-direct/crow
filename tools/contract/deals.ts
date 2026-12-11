import type { Held, Space, Worth } from './spaces.ts';

export const SILENT = 'silent';
export type Picks = Readonly<Record<string, string>>;
export interface Deal {
  picks: Picks;
  worth: Worth;
}

export function worthOf(s: Space, picks: Picks): Worth {
  let [b, v] = [0, 0];
  for (const i of s.issues) {
    const w = i.choices.find((x) => x.id === picks[i.id])?.worth ?? i.silent;
    b += w[0];
    v += w[1];
  }
  for (const p of s.pairings) {
    if (!p.both.every((x) => picks[x.split('.')[0]!] === x.split('.')[1])) continue;
    b += p.worth[0];
    v += p.worth[1];
  }
  return [b, v];
}

export function heldPoints(h: Held, microUsd: bigint): number {
  const span = BigInt(h.full - h.none) * 1_000_000n;
  const tenths = ((microUsd - BigInt(h.none) * 1_000_000n) * BigInt(h.points * 10)) / span;
  return Math.min(h.points * 10, Math.max(0, Number(tenths))) / 10;
}

export function every(s: Space): Deal[] {
  let all: Picks[] = [{}];
  for (const i of s.issues) all = all.flatMap((p) => [...i.choices.map((x) => x.id), SILENT].map((id) => ({ ...p, [i.id]: id })));
  return all.map((picks) => ({ picks, worth: worthOf(s, picks) }));
}

export const apart = (a: Picks, b: Picks): number => Object.keys(a).filter((k) => a[k] !== b[k]).length;
const sum = (w: Worth) => w[0] + w[1];
const better = (a: Worth, b: Worth) => a[0] >= b[0] && a[1] >= b[1] && sum(a) > sum(b);

export function frontier(deals: readonly Deal[]): Deal[] {
  const out: Deal[] = [];
  let best = -Infinity;
  for (const d of [...deals].sort((a, b) => b.worth[0] - a.worth[0] || b.worth[1] - a.worth[1])) {
    if (d.worth[1] <= best) continue;
    best = d.worth[1];
    out.push(d);
  }
  return out;
}

export function neighbours(s: Space, picks: Picks): Picks[] {
  return s.issues.flatMap((i) => [...i.choices.map((x) => x.id), SILENT].filter((id) => id !== picks[i.id]).map((id) => ({ ...picks, [i.id]: id })));
}

const FAIR_SPLIT = 8;
export interface Shape {
  all: number;
  worthSigning: number;
  frontier: number;
  kinds: Deal[];
  best: number;
  middle: Worth;
}

export function shape(s: Space, o: { near?: number; apart?: number } = {}): Shape {
  const near = o.near ?? 0.88;
  const far = o.apart ?? 4;
  const deals = every(s);
  const gain = (d: Deal): Worth => [d.worth[0] + FAIR_SPLIT / 2 - s.walk.buyer.points, d.worth[1] + FAIR_SPLIT / 2 - s.walk.seller.points];
  const ok = deals.filter((d) => gain(d).every((g) => g > 0));
  const best = Math.max(...ok.map((d) => sum(gain(d))));
  const peaks = ok.filter((d) => sum(gain(d)) >= near * best && neighbours(s, d.picks).every((n) => !better(worthOf(s, n), d.worth)));
  const kinds: Deal[] = [];
  for (const d of peaks.sort((a, b) => sum(b.worth) - sum(a.worth))) if (kinds.every((k) => apart(k.picks, d.picks) >= far)) kinds.push(d);
  const middle = Object.fromEntries(s.issues.map((i) => {
    const byGap = [...i.choices].sort((a, b) => a.worth[0] - a.worth[1] - (b.worth[0] - b.worth[1]));
    return [i.id, byGap[Math.floor((byGap.length - 1) / 2)]!.id];
  }));
  return { all: deals.length, worthSigning: ok.length, frontier: frontier(ok).length, kinds, best, middle: worthOf(s, middle) };
}

export function helpsBoth(s: Space, picks: Picks, leave: readonly string[] = []): { issue: string; to: string; worth: Worth } | undefined {
  const now = worthOf(s, picks);
  return neighbours(s, picks)
    .map((n) => {
      const issue = Object.keys(n).find((k) => n[k] !== picks[k])!;
      return { issue, to: n[issue]!, worth: worthOf(s, n) };
    })
    .filter((x) => !leave.includes(x.issue) && x.to !== SILENT && x.worth[0] > now[0] && x.worth[1] > now[1])
    .sort((a, b) => sum(b.worth) - sum(a.worth))[0];
}
