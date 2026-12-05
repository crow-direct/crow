import { problem, type Problem } from './problem.js';
import { err, ok, type Result } from './result.js';
import type { Rulebook, Timestamp, Timing } from './types.js';

export interface TimingBounds {
  latestAppealBy: Timestamp;
  latestAppealDecideBy: Timestamp;
}

export function instant(ts: Timestamp): number | undefined {
  const ms = Date.parse(ts);
  return Number.isNaN(ms) || ms % 1000 !== 0 ? undefined : ms;
}

export const addSeconds = (ts: Timestamp, seconds: number): Timestamp => new Date(Date.parse(ts) + seconds * 1000).toISOString();

export const toTimestamp = (ms: number): Timestamp => new Date(ms).toISOString().replace('.000Z', 'Z');

export const plusSeconds = (ts: Timestamp, seconds: number): Timestamp => toTimestamp(Date.parse(ts) + seconds * 1000);

export const wholeSecond = (ms: number): Timestamp => toTimestamp(Math.floor(ms / 1000) * 1000);

const ORDER = ['offerExpiresAt', 'fundBy', 'deliverBy', 'judgeBy', 'fallbackBy'] as const;

export function validateTiming(timing: Timing, rulebook: Pick<Rulebook, 'minWindowsSec'>): Result<TimingBounds, Problem> {
  const violations: string[] = [];
  const at = new Map<string, number>();
  for (const key of ORDER) {
    const ms = instant(timing[key]);
    if (ms === undefined) violations.push(`${key} must be an RFC 3339 timestamp in whole seconds`);
    else at.set(key, ms);
  }
  if (violations.length) return err(problem('invalid_terms', violations.join('; ')));

  const ms = (key: (typeof ORDER)[number]): number => at.get(key)!;
  for (let i = 1; i < ORDER.length; i++) {
    const [a, b] = [ORDER[i - 1]!, ORDER[i]!];
    if (!(ms(a) < ms(b))) violations.push(`${a} < ${b} violated`);
  }

  const min = rulebook.minWindowsSec;
  const windows: Array<[name: string, seconds: number, minimum: number]> = [
    ['judge window (judgeBy - deliverBy)', (ms('judgeBy') - ms('deliverBy')) / 1000, min.judge],
    ['fallback window (fallbackBy - judgeBy)', (ms('fallbackBy') - ms('judgeBy')) / 1000, min.fallback],
    ['appeal window (appealWindowSec)', timing.appealWindowSec, min.appealWindow],
    ['appeal decision window (appealDecideSec)', timing.appealDecideSec, min.appealDecide],
  ];
  for (const [name, seconds, minimum] of windows) {
    if (seconds < minimum) violations.push(`${name} is ${seconds}s, below the rulebook minimum ${minimum}s`);
  }
  if (violations.length) return err(problem('invalid_terms', violations.join('; ')));

  const latestAppealBy = addSeconds(timing.fallbackBy, timing.appealWindowSec);
  return ok({ latestAppealBy, latestAppealDecideBy: addSeconds(latestAppealBy, timing.appealDecideSec) });
}
