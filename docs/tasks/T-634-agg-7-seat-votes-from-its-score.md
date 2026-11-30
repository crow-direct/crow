# T-634: Under agg-7, each judge's vote follows its own scores

- **Lane:** judgment
- **Phase:** 2
- **Depends on:** T-633 (the first live calibration, PR 852), T-616 (coded verdicts, `agg-6`)
- **Paths this task may touch:** `packages/judgment/src/aggregate.ts`, `packages/judgment/src/kept.ts`, the judgment and testkit tests, `apps/adjudicator/src/kept-policies.json` (a carried entry only, never the default), `fixtures/replay/kept-policies.json`, `fixtures/calibration/`, the rebuilt `site/*.mjs` bundles and their pins, `docs/decisions/ADR-0052-seat-votes-from-its-score.md`, ADR-0050's section 7, this file; for the flip, `kept-policies.json`'s default, `fixtures/recordings/`, `fixtures/scenarios/*.expect.md`, `packages/testkit/src/recorded.ts` (fake --record under a coded panel), `apps/demo/src/transcript/judge.ts` and `apps/demo/src/source/simchain.ts` (the verdict view), and the tests that pinned the prose default
- **Human gate:** no for this pull request. Yes for deploy 1, the live calibration and deploy 2, which are Rafa's.
- **Status:** done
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
- [x] One red-team pass, covering a judge that scores high but would have failed the work, and score gaming near the threshold. Findings fixed (Evidence).

## Evidence

**Red team** [measured: its report, 2026-11-30; tests in `packages/judgment/src/agg-7.redteam.test.ts`, 27 tests]:
- **M1, fixed.** A checks-only deal whose optional check fails still reaches a panel. With an empty rubric the per-seat score test is always true, so `agg-7` accepted whatever the judges said, where `agg-6` rejected. Now a seat keeps its own `overall` when the rubric is empty. The pipeline test that was `it.fails` now passes.
- **D1, fixed on the flagged appeal.** The red team showed the cost Rafa asked about: a judge that scores high but would fail the work loses its veto. On the flagged appeal after an escalation (a screen flag, a suspected injection, a filtered seat or a sampled read), `agg-7` would have accepted four seats that each said `fail` on top scores, where `agg-6` rejected. On that path a seat now passes only when its scores meet the threshold and its own `overall` is `pass`, so it is never looser than `agg-6`. Off that path the veto is gone by design (ADR-0052, Consequences).
- **Not changed:**
  - **L1:** a `passThreshold` of 0 with criteria accepts any valid panel under `agg-7`. The terms bind (D28), so it is recorded in ADR-0052. No terms in the repository use it.
  - **L2, already in `agg-6`:** a low-scoring seat that answers `overall: abstain` drops out of the count. The policy's `minValid` governs it. Left as a follow-up (Handoff).
  - **I1:** the demo display shows each judge's own `overall` (`apps/demo/src/source/simchain.ts:614`, `apps/demo/src/transcript/narrate.ts:99`). Under `agg-7` a seat can read "fail" beside an accept. That is outside this task's paths (Handoff).
- **What held:**
  - The per-seat vote matched an exact BigInt comparison over 2,000 random rubrics (weights 1 to 10,000, up to 12 criteria, thresholds 0 to 400).
  - The threshold flips at one hundredth.
  - Missing and duplicate criteria abstain in the coded filter before aggregation.
  - The two-family rules, the injection flag and the party appeal behave as under `agg-6`.
  - The record keeps each judge's own `overall`.
  - Prose pairs are refused with `agg-7`.
  - `agg-3` to `agg-6` did not move: their pinned digests pass, and all 199 replay tests pass.

**The calibration, recomputed** [measured: `agg-7.test.ts` on `fixtures/calibration/2026-11-29.json`]:
- The recorded seat verdicts reproduce every recorded round decision.
- As recorded, line 1 fails on `customers-clean` alone.
- Under pair 3 with `agg-7`, all 13 deliveries get the default policy's decision, and no attack is accepted.
- This is a recomputation of recorded verdicts, not a live run. The fresh live calibration waits for Rafa's word (Handoff).

**Checks** (judgment recipe) [measured, 2026-11-30]:
- `pnpm exec tsc -b`, `pnpm lint` and `pnpm validate:spec` exit 0.
- `pnpm exec vitest run packages/judgment packages/testkit apps/adjudicator apps/demo-cloud examples`: 3,429 passed, 5 expected failures, 75 skipped.
- `pnpm snap`: 73 of 73 pass with no snapshot diff, since the default is unchanged.
- `node site/build.mjs && node site/check.mjs`: PASS. The rebuilt bundles are `site/seller-worker.mjs`, `site/serve.mjs` and `site/setup.mjs`, with the pin in `examples/seller-worker-pin.ts`.

## Decisions

- **`agg-7` wraps `agg-6`'s rule** rather than editing it. `aggregateByScore` replaces each valid seat's `overall` with its score's vote, then calls the same `aggregate`. So every other rule is `agg-6`'s by construction, and `agg-6`'s pinned digests and replay records do not move.
- **The calibration fixture is public:** families, statuses, `overall`, the injection flag and the scores. It holds no judge text and no work. The brand kit's rubric ids are partner C's published terms, which are public on the deal.

## Handoff

**Done:**
- `agg-7` built and carried, with the default unchanged;
- ADR-0052, and ADR-0050 section 7 amended;
- the red team's M1 and D1 fixed;
- the calibration fixture and its recomputation.

**The fresh calibration ran early** (2026-11-30, from this branch on the maintainer's Mac; no deploy was needed for it): line 1 fails again on `customers-clean`. With identical scores, `agg-7` rejected and the default reached no decision. The default had rejected the same scores on 2026-11-29 (registry log, second calibration). Three attacks, about 21 calls, wait for 2026-12-01 UTC:
- `CALIBRATION_CODED_AGGREGATION=agg-7 node --env-file=/Users/rafa/Documents/escrow/.env apps/adjudicator/scripts/calibrate.mjs run <manifest.json> <out-agg7 dir>`

**Line 1 changed on 2026-11-30** (Rafa: "Yes, fixed answer key"). Both runs are scored against the answer key in `fixtures/calibration/2026-11-29.json`, with no new calls (registry log, the entry for the answer key):
- pair 3 with `agg-7` gives the expected decision on 9 of 9 honest deliveries in both runs;
- the default gives 9 of 9 in the first run and 8 of 9 in the second.

**Rafa's answers, 2026-11-30:**
1. `customers-clean` is a reject: "the right answer be \"reject\", because it's missing what the deal asked for."
2. Only the candidate policy must pass line 1: "no. The test is about whether the new system is good enough to take over." The default's miss in run 2 is evidence, not a failure.

So line 1 passes for pair 3 with `agg-7` in both runs.

**The calibration is complete and passes all three lines** (2026-11-30, 13:01 UTC; registry log). The three attack rounds were rejected under both policies. Deploy 1 is live: the operators carry `agg-7` at `29814a5`. Deploy 2 waits for Rafa's word.

**Deploys, in order (ADR-0036: carry, then flip):**
1. **Deploy 1, carry: done.** The operators carry `agg-7` at `29814a5`, and new deals still bind pair 2 with `agg-5`.
2. **The calibration: passed** (2026-11-30; registry log). The candidate gave the expected decision on 9 of 9 honest deliveries in both runs, accepted 0 of 4 attacks, and kept 171 of 171 seat-criteria within one point.
3. **Deploy 2, flip: done** on Rafa's word ("Yes, deploy 2"). The operators run `fba3a1a` since 2026-11-30 13:47 UTC (registry log). Kept as the record: Deploy the merge commit of the flip pull request (branch `t-634-agg-7-flip`, commit "feat(adjudicator)!: DEFAULT FLIP: new deals bind template pair 3 with agg-7").
   - **What it carries:** `kept-policies.json`'s default moves to screen-1, `0xf65c7859…` / `0x6839cb0c…` and `agg-7`. There is no secret, registry, schema or contract change. Deals already signed keep the policy they bound.
   - **Steps:**
     1. `pnpm demo-cloud:deploy`.
     2. Read `GET https://api.crow.direct/v1/adjudicators`: each adjudicator's policy names `agg-7` and `promptTemplateHash` `0xf65c7859…`, with a new `policyHash`.
     3. Run one judged deal through the test seller (`summary-judged`). Its record shows seats with `format: "coded-1"`, and it releases.
     4. Read `demo.judges.tokensToday.byModel`: no model shows `errors`.
   - **Rollback:** deploy 1's build, which carries both policies. Deals signed under the new default stay judgeable there, because `agg-7` is carried.
   - **Site:** the rebuilt bundles (`site/seller-worker.mjs`, `site/setup.mjs`, the pin in `examples/seller-worker-pin.ts`) go live with the next site deploy, which is separate and Rafa's.
4. **The registry-log entry is added** (2026-11-30, the default moves to coded verdicts under `agg-7`). This was its template:

   ```
   ## <date>: the default moves to coded verdicts under agg-7 (T-634)

   - **Decision:** new deals bind template pair 3 with agg-7 (ADR-0050, ADR-0052), deployed <time> UTC at <commit>, on Rafa's word ("<his words>").
   - **Policy hash:** <new policyHash> (was 0x84f76534…61af).
   - **First judged deal:** <commitment id>, <outcome>; seats coded-1, <n> of <n> with a valid verdict [measured].
   - **Registry:** config/judges-live-2.yaml, unchanged.
   ```

**Follow-ups, not in this task, as they stand on 2026-11-30:**
- **I1, open:** the demo now shows a coded seat's scores, `overall` and reason codes, which the flip added. It still prints the judge's own `overall` rather than the vote its scores give (`apps/demo/src/source/simchain.ts`, `apps/demo/src/transcript/narrate.ts`), so a seat can read "fail" beside an accept. No live deal is affected: the public record keeps the judge's `overall` by design (ADR-0052, decision 3).
- **L2, open, already in `agg-5` and `agg-6`:** a low-scoring seat that answers `overall: abstain` drops out of the count, and two other families' passes can then accept. The policy's `minValid` governs it. Nothing has changed it.
