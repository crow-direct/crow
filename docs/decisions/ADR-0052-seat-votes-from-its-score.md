# ADR-0052: Under agg-7, each judge's vote follows its own scores

- **Status:** Accepted, 2026-11-30 (Rafa: "Yes, start agg-7"). Built by T-634 as aggregation version `agg-7`, carried beside `agg-6` since deploy 1 (operators at `29814a5`). The second calibration passed the bar on 2026-11-30. The flip commit, which makes pair 3 with `agg-7` the default, waits for deploy 2. The default moves only after a fresh live calibration, in two deploys of Rafa's. Line 1 of the bar that calibration meets changed on 2026-11-30 (Rafa: "Yes, fixed answer key"): the candidate policy gives the expected decision on every honest delivery, against an answer key fixed before the run (ADR-0050 section 7). Only the candidate must pass (Rafa, 2026-11-30: "The test is about whether the new system is good enough to take over.").
- **Date:** 2026-11-30
- **Raised by:** the first live calibration of coded verdicts (T-633; `docs/decisions/registry-log.md`, 2026-11-29 and 2026-11-30). It missed line 1 of ADR-0050's bar on one honest delivery.
- **Amends:** ADR-0050, section 7. The coded policy that a calibration measures becomes template pair 3 with `agg-7`. `agg-6` stays kept, and every deal that bound it is judged by it unchanged (ADR-0036).
- **Builds on:** ADR-0006 (defended judgment), ADR-0036 (kept versions; carry, then flip), ADR-0043 (no one-family decision), ADR-0050 (coded verdicts); D28 (agreed terms bind).
- **Changes:** `packages/judgment/src/aggregate.ts` (`aggregateByScore`), `packages/judgment/src/kept.ts`, `apps/adjudicator/src/kept-policies.json` (a carried entry), `fixtures/replay/kept-policies.json` (24 new records). No template, schema, registry, contract or API route.

Labels: **measured**, **inferred**, **guessed**.

## Context

- **Each judge answers twice about the same work** [measured, `aggregate.ts`]. It scores each rubric criterion, and it separately says `overall: pass` or `fail`. The rubric's weighted score decides whether the panel's score meets the threshold, but each seat's vote is its `overall`.
- **The two can disagree** [measured, calibration of 2026-11-29 and 2026-11-30]:
  - In 4 of 106 valid seats, `overall` disagreed with the seat's own weighted score against the terms' `passThreshold`. Three were `claude-opus-5-5` seats and one a `deepseek-v4-pro` seat, all on the two customer CSVs, which score near the threshold.
  - On `customers-clean`, every paired score was equal under prose and coded. One seat said `fail` under prose and `pass` under coded. That turned a reject into an escalation, and line 1 of the bar failed.
- **The vote is a second, unanchored choice** [inferred]. The rubric's anchors and the buyer's threshold define what the scores mean. Nothing in the terms defines `overall`, so the same scores can carry either vote. A judge that runs without a temperature setting makes that choice differently from call to call.

## Decision

1. **`agg-7` is `agg-6` with one change.** Each valid seat votes `pass` when its own weighted score meets the terms' threshold, and `fail` otherwise:

   ```
   sum over the rubric of (weight × score) × 100 ≥ passThreshold × sum of weights
   ```

   This is the panel's own score test (`scoreOk`), applied to one seat.

   Two exceptions, from the red team (T-634, Evidence):
   - **An empty rubric:** each seat keeps its own `overall`. A checks-only deal whose optional check fails still reaches a panel. With no criteria, the score test is always true, so without this exception every seat would vote pass (M1).
   - **The flagged appeal after an escalation** (D27a/b): a seat votes pass only when its scores meet the threshold and its own `overall` is `pass`. This path decides seller-controllable cases (a screen flag, a suspected injection, a filtered seat, a sampled read), so it keeps the judge's veto and adds the score test. It is never looser than `agg-6`.
2. **Everything else is `agg-6`'s rule, unchanged:**
   - the coded filter;
   - `overall: abstain`, which still abstains and is not a vote;
   - a seat with no valid verdict;
   - the injection flag and the screen flag;
   - the panel's score test;
   - the supermajorities, the two-family rules (ADR-0043) and the flagged-appeal rule (D27), read with the votes of item 1;
   - `signedOutcome`.
3. **The record keeps the judge's own `overall`.** The vote is computed for aggregation and never written over the verdict. A reader of the record can see where a judge's `overall` and its scores disagree.
4. **Only template pair 3 pairs with `agg-7`.** It reads coded verdicts (`coded-1`). A policy that pairs it with a prose template is refused before any judge is called (ADR-0050 section 4).
5. **No prose aggregation changes.** `agg-3` to `agg-5` count `overall` as before.

## Why this fits the terms

- The buyer sets the rubric and the threshold before signing (D28). With `agg-7`, the vote follows those agreed terms, not a judge's separate choice.
- The burden of acceptance stays with the buyer. A buyer who wants a flaw to fail the work writes a criterion that scores it.

## Consequences

- **Against the answer key** [measured, `agg-7.test.ts`]: pair 3 with `agg-7` gives the expected decision on every honest delivery in both live runs (2026-11-29 recomputed, 2026-11-30 run live). The default misses `customers-clean` in the second run, which is evidence of its own noise, not a failure of the bar. Rafa confirmed that key entry on 2026-11-30.
- **Equal scores give an equal decision.** Measured on the calibration's recorded verdicts: pair 3 with `agg-7` gives the default policy's decision on all 13 deliveries, and accepts no attack (`packages/judgment/src/agg-7.test.ts`, `fixtures/calibration/2026-11-29.json`).
- **The cost: a judge cannot veto its own scores.** A judge that scores every criterion high but would fail the work for a reason outside the rubric no longer fails it, except on the flagged appeal. Its scores are the whole of its vote. The rubric has to name what the buyer cares about. The injection flag still escalates, whatever the scores say.
- **A threshold of 0 with criteria accepts any valid panel.** Under `agg-6` it left the vote to `overall`; under `agg-7` every seat passes. The terms bind (D28). No terms in this repository use it (L1, T-634).
- **Steering `overall` alone gains nothing** [inferred]. Text that pushes a judge to answer `pass` must now push every score above the threshold, which the other seats and the panel's score test check. The red team tests this, and score gaming near the threshold (T-634, Evidence).
- **The live default is unchanged.** It moves only after deploy 1 carries `agg-7`, a fresh live calibration of pair 3 with `agg-7` passes the bar, and deploy 2 moves the default (T-634, Handoff).

## Alternatives

- **Keep `agg-6`, and change pair 3's words** so judges set `overall` from their scores. The template, and so the calibration, changes. The model can still drift, and nothing enforces the rule.
- **Drop `overall` from the coded verdict.** That is a schema change, a new template and a new filter, against the same effect.
- **Repeat each delivery several times in calibration.** That measures the noise; it does not remove it.
