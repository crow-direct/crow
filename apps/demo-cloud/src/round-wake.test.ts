import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DRAND_QUICKNET, parseCommitment, type EscrowState } from '@holdback/core';
import { describe, expect, it } from 'vitest';
import { ROUND_WAKE_MS, roundPublicAt, workAt } from './world.js';

const example = parseCommitment(JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', '..', 'spec', 'examples', 'commitment.example.json'), 'utf8')));
if (!example.ok) throw new Error('the spec example must parse');
const terms = example.value as unknown as EscrowState['terms'];
const judgeBy = Date.parse(terms.timing.judgeBy);
const fallback = terms.adjudication.fallbackAdjudicator.toLowerCase();
const appeal = terms.adjudication.appealAdjudicator.toLowerCase();
const ours = (who: string) => (a: string) => a.toLowerCase() === who;
const state = (over: Record<string, unknown>) => ({ id: '0x' + '0'.repeat(64), terms, beaconSource: 'drand-quicknet', ...over }) as unknown as EscrowState;
const published = (r: number) => (DRAND_QUICKNET.genesis + (r - 1) * DRAND_QUICKNET.period) * 1000;
const roundAt = (t: number) => Math.floor((t - DRAND_QUICKNET.genesis) / DRAND_QUICKNET.period) + 1;

describe('the round wake (ADR-0032 §3.5, T-378 part 6)', () => {
  it('takes over at judgeBy, before the round, and wakes the fallback to decide when its round is public', () => {
    expect(workAt(state({ kind: 'Delivered' }), ours(fallback), judgeBy - 60_000, 29)).toEqual([judgeBy]);
    const round = roundAt(judgeBy / 1000 - 1 + 29) + 1;
    const [wake] = workAt(state({ kind: 'FallbackJudging' }), ours(fallback), judgeBy, 29)!;
    expect(wake).toBe(published(round) + ROUND_WAKE_MS);
    expect(wake! - judgeBy).toBeGreaterThanOrEqual(29_000 + ROUND_WAKE_MS);
    expect(wake! - judgeBy).toBeLessThanOrEqual(31_000 + ROUND_WAKE_MS);
    expect(workAt(state({ kind: 'FallbackJudging' }), ours(fallback), wake! + 5_000, 29)).toEqual([wake! + 5_000]);
  });

  it('with the primary and the fallback both ours, the primary acts now and the takeover stays at judgeBy', () => {
    const both = (a: string) => a.toLowerCase() === fallback || a.toLowerCase() === terms.adjudication.adjudicator.toLowerCase();
    const now = judgeBy - 60_000;
    expect(workAt(state({ kind: 'Delivered' }), both, now, 29)).toEqual([now, judgeBy]);
  });

  it('a fallback window shorter than the margin: the decision wake falls after fallbackBy, and the deal is dropped once fallbackBy passes', () => {
    const fallbackBy = new Date(judgeBy + 20_000).toISOString().replace('.000Z', 'Z');
    const short = state({ kind: 'FallbackJudging', terms: { ...terms, timing: { ...terms.timing, fallbackBy } } });
    const [wake] = workAt(short, ours(fallback), judgeBy, 29)!;
    expect(wake).toBeGreaterThan(Date.parse(fallbackBy));
    expect(workAt(short, ours(fallback), Date.parse(fallbackBy), 29)).toBeNull();
  });

  it("a chain stamped 30 minutes ahead leaves no round before a short fallback window ends; a window above 30 minutes does (docs/neutrality.md, residual 2)", () => {
    const at = (windowSec: number) => {
      const fallbackBy = new Date(judgeBy + windowSec * 1000).toISOString().replace('.000Z', 'Z');
      const [wake] = workAt(state({ kind: 'FallbackJudging', terms: { ...terms, timing: { ...terms.timing, fallbackBy } } }), ours(fallback), judgeBy, 29, undefined, false, 1_800_000)!;
      return wake! - Date.parse(fallbackBy);
    };
    expect(at(120)).toBeGreaterThan(0);
    expect(at(1_800)).toBeGreaterThan(0);
    expect(at(2_100)).toBeLessThan(0);
  });

  it('wakes the appeal adjudicator when the escalation round is public, not at once', () => {
    const at = '2026-11-02T10:00:00Z';
    const s = state({ kind: 'Escalated', escalation: { by: 'primary', at, appealDecideBy: '2026-11-02T10:05:00Z' } });
    const round = roundAt(Date.parse(at) / 1000 + 29) + 1;
    expect(workAt(s, ours(appeal), Date.parse(at), 29)).toEqual([published(round) + ROUND_WAKE_MS]);
    const later = published(round) + 10_000;
    expect(workAt(s, ours(appeal), later, 29)).toEqual([later]);
  });

  it('changes nothing at a margin of 0: the fallback at judgeBy, the appeal adjudicator at once', () => {
    expect(workAt(state({ kind: 'Delivered' }), ours(fallback), judgeBy - 60_000, 0)).toEqual([judgeBy]);
    const at = '2026-11-02T10:00:00Z';
    const s = state({ kind: 'Escalated', escalation: { by: 'primary', at, appealDecideBy: '2026-11-02T10:05:00Z' } });
    expect(workAt(s, ours(appeal), Date.parse(at), 0)).toEqual([Date.parse(at)]);
    expect(roundPublicAt(s, 'appeal', 0)).toBeNull();
  });
});
