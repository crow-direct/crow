# T-640: The deal-record test waits for the appeal expiry before it reads

- **Lane:** examples
- **Phase:** 2
- **Depends on:** T-333, T-492
- **Paths this task may touch:** `examples/deal-record.test.ts`, this file
- **Human gate:** no
- **Status:** done with the merge of pull request 867 on 2026-11-30
- **Agent/session:** agent-a6cd181d (subagent of the coordinator), 2026-11-30
- **Roadmap row:** none

## What exists

`examples/deal-record.ts` reads each operator's state, terms, events and settlement, and fills a row field only when every operator agrees on its section (T-333). `row.outcome` comes from the outcome section, which holds `escrowState`, `appealState`, `settledAt` and `finalAt`. `row.refundedTo` comes from the settlement section.

The test's `deal()` helper waits for `finalAt`. With the default appeal window of 0 s, SimChain sets `finalAt` the moment a judged deal settles. The appeal expiry lands later, when the primary adjudicator's next pass sends it, and it moves `appealState` from `none` to `expired` (SimChain only, ADR-0031 §8).

## Intent

The CI job "test (4/4)" failed once on 2026-11-30 at 14:06 UTC (run 46434722173, job 141903577969, PR 866, which changes only spec documents). The test "retries a 429 and a 500 on the events read, and the refund is in the record" found `outcome: null` with `refundedTo` set, on its 429 pass.

Goal: find why the record can carry a refund without its outcome, prove it with a measured reproduction, and fix the tool if a settled record can contradict itself, or the test if the test reads too early.

Non-goals: changing how `deal-record.ts` merges sections or fills the row; rerunning CI to get past the failure.

## Acceptance criteria

- [x] The cause is named and reproduced, with failure counts.
- [x] The fix makes the reproduction pass.
- [x] The test passes in a loop under CPU load, and the whole file passes several times.

## Evidence

- **Cause** [measured, code read]: `deal()` returns while the refunded deal's appeal expiry is still pending. The record then reads operator 1 through the test's proxy a few milliseconds after operator 0. When the expiry lands between the two state reads, operator 0 says `appealState: none` and operator 1 says `expired`, so the outcome section disagrees and `row.outcome` reads null. The settlement section does not change, so `refundedTo` stays set. Only the 429 pass can hit it: the 500 pass starts more than 2 s later, after the expiry.
- **The deal is still moving when `deal()` returns** [measured, probe in `reports/scratch/zz-gap-scratch.test.ts.txt`]: in 10 of 10 refunded deals, `appealState` was `none` when `deal()` returned. The expiry landed 12 ms to 105 ms later on an idle Mac.
- **Reproduction, emulated window** [measured, probe in `reports/scratch/zz-probe-scratch.test.ts.txt`]: the same 429 proxy as the test, with operator 1's state read held back. Before the fix: 0 of 15 deals split at 30 ms, 8 of 15 at 60 ms, 15 of 15 at 120 ms; every split was `none` at operator 0 against `expired` at operator 1, as in CI. After the fix: 0 of 15 at 60 ms and 0 of 15 at 120 ms, and `appealState` was no longer `none` at return in 0 of 15.
- **The test alone, before the fix** [measured]: 15 of 15 passed idle and 25 of 25 passed under 16 busy processes on 8 cores. The window is too narrow to hit on the Mac without added latency.
- **The test alone, after the fix** [measured]: 15 of 15 passed idle and 25 of 25 passed under 16 busy processes on 8 cores.
- **The whole file, after the fix** [measured]: `pnpm exec vitest run examples/deal-record.test.ts` passed 5 of 5 runs, 21 of 21 tests each, in 19.2 s to 19.4 s.
- **Checks** [measured]: ESLint on the test file has no findings; `pnpm build` (`tsc -b`) passes; `node scripts/id-check.mjs` passes for this branch and title.
- **The tool on a live deal** [inferred, code read]: phase-one settlement has no party appeal and no appeal expiry, and `finalAt` equals `settledAt`, so a settled phase-one deal's outcome section does not move after settlement. The split needs SimChain's full protocol.

## Decisions

- **Fix the test, not the tool.** The record named a real disagreement: the two operators answered at different moments of a deal that was still changing. It said so in `disagreements`, and a null row field means the operators did not agree, not that no refund happened. `deal()` now waits until `finalAt` is set and the state lists no `appealBy` deadline, which the state drops once the appeal expiry lands. A deal with no appeal step, such as a reclaim, never lists one.

## Handoff

- Done: the cause, the measured reproduction and the one-loop change in `examples/deal-record.test.ts`.
- Not done: nothing in scope.
- Resume: the probes named in Evidence live in `reports/scratch/` of the task's checkout and are not committed.
- Open question: `row.outcome`, `row.reclaimed` and `row.lateWork` go null when the operators disagree on any outcome field, `appealState` included, even when they agree on `escrowState`. Whether the row should fill `outcome` from an agreed `escrowState` alone is a design question for the triage list, not this fix.
