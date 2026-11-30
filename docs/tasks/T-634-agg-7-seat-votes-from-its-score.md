# T-634: Under agg-7, each judge's vote follows its own scores

- **Lane:** judgment
- **Phase:** 2
- **Depends on:** T-633 (the first live calibration, PR 852), T-616 (coded verdicts, `agg-6`)
- **Paths this task may touch:** `packages/judgment/src/aggregate.ts`, `packages/judgment/src/kept.ts`, the judgment and testkit tests, `apps/adjudicator/src/kept-policies.json` (a carried entry only, never the default), `fixtures/replay/kept-policies.json`, `fixtures/calibration/`, the rebuilt `site/*.mjs` bundles and their pins, `docs/decisions/ADR-0052-seat-votes-from-its-score.md`, ADR-0050's section 7, this file
- **Human gate:** no for this pull request. Yes for deploy 1, the live calibration and deploy 2, which are Rafa's.
- **Status:** in review
- **Agent/session:** r4-judge-calibration, 2026-11-30; branch `t-634-agg-7`
- **Roadmap row:** N234

## What exists

Read on 2026-11-30 at `origin/main` `2d57a7ed`.
- **`agg-6`** counts each seat's `overall` as its vote (`packages/judgment/src/aggregate.ts`, `decide`). It reads the seat's scores only for the panel's weighted score.
- **The calibration of 2026-11-29 and 2026-11-30** (T-633) missed line 1 of ADR-0050's bar on one honest delivery. In 4 of 106 valid seats, the `overall` contradicted the seat's own weighted score.
- Nothing derives a seat's vote from its scores. The task is still needed.

## Intent

Under the coded policy, a judge's vote is whatever its own scores say against the buyer's agreed threshold, so equal scores give an equal decision. This goes in as a new kept aggregation, `agg-7`, carried beside `agg-6`.

- **Inputs:** coded verdicts, as under `agg-6`.
- **Outputs:** `agg-6`'s decision and record, with each valid seat's vote taken from its weighted score. The record keeps the judge's own `overall`.
- **Non-goals:**
  - no template, schema or registry change;
  - no change to `agg-3` to `agg-6`;
  - no default move and no deploy;
  - no new live calibration (it waits for Rafa's word).

## Context

ADR-0052 (this design), ADR-0050, ADR-0036, ADR-0043; D28. T-633's registry-log entry.

## Acceptance criteria

- [x] A seat at or above the threshold votes pass, and below it votes fail, whatever its `overall` says. The threshold itself passes, and one hundredth below fails (`agg-7.test.ts`).
- [x] `overall: abstain`, a missing verdict, the injection flag, the screen flag and the one-family rule behave as under `agg-6` (`agg-7.test.ts`).
- [x] `agg-7` reads coded verdicts only; a prose pair with `agg-7` is refused. `agg-6` is unchanged (`agg-7.test.ts`, `kept.test.ts`, the pinned digests in `aggregate.test.ts`, and the replay of every kept version).
- [x] The calibration's recorded verdicts recompute to every recorded decision. Under `agg-7`, the coded policy gives the default policy's decision on all 13 deliveries and accepts no attack (`agg-7.test.ts`, `fixtures/calibration/2026-11-29.json`).
- [x] `kept-policies.json` carries `agg-7`, and the default is unchanged.
- [ ] One red-team pass, covering a judge that scores high but would have failed the work, and score gaming near the threshold. Findings fixed (Evidence).

## Evidence

Filled in before review.

## Decisions

- **`agg-7` wraps `agg-6`'s rule** rather than editing it. `aggregateByScore` replaces each valid seat's `overall` with its score's vote, then calls the same `aggregate`. So every other rule is `agg-6`'s by construction, and `agg-6`'s pinned digests and replay records do not move.
- **The calibration fixture is public:** families, statuses, `overall`, the injection flag and the scores. It holds no judge text and no work. The brand kit's rubric ids are partner C's published terms, which are public on the deal.

## Handoff

Filled in before review.
