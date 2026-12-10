import { describe, expect, it } from 'vitest';
import { elapsedSeconds, verdict } from '../scripts/ci-time-budget.mjs';

const created = '2026-12-09T14:11:01Z';
const jobs = [
  { status: 'completed', completed_at: '2026-12-09T14:17:00Z' },
  { status: 'completed', completed_at: '2026-12-09T14:24:47Z' },
  { status: 'in_progress', completed_at: null },
];

describe('ci-time-budget', () => {
  it.each([
    ['first attempt, from creation to the last finished job', { run_attempt: 1, created_at: created, run_started_at: created }, 826],
    ['rerun, from the attempt start', { run_attempt: 2, created_at: '2026-12-09T13:00:00Z', run_started_at: '2026-12-09T14:20:00Z' }, 287],
  ])('%s', (_, run, seconds) => expect(elapsedSeconds(run, jobs)).toBe(seconds));

  it.each([
    [15, true, 'ci-time-budget: pass, 13m46s against a 15 min limit'],
    [13, false, 'ci-time-budget: fail, 13m46s against a 13 min limit'],
  ])('a normal run of 826 s against a %i min limit', (limit, ok, line) => expect(verdict(826, limit)).toEqual({ ok, line }));
});
