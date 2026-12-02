# T-646: The daily-cap tests read the server's own clock for retryAfterSec

- **Lane:** api (tests)
- **Phase:** 2
- **Depends on:** none
- **Paths this task may touch:** `apps/demo-cloud/src/limits.test.ts`; this file.
- **Human gate:** no.
- **Status:** done with the merge of pull request 874 on 2026-11-30
- **Agent/session:** limits-retry-after-flake, 2026-11-30; branch `t-646-retry-after-clock`
- **Roadmap row:** none (flaky test, 2026-11-30)
- **Change kind:** 4, API and operator code (tests only)

## Intent

Remove the intermittent failure of `neutrality.operator-daily-cap` in `apps/demo-cloud/src/limits.test.ts`. It failed in CI on 2026-11-30 (run 46494665378, job 142116281211, "test (4/4)", on PR 873, which changes only `packages/settlement/evm/signer-reads.ts`): `expected 16526 to be 16525` at `expectRateLimited`, line 75. The test must still check the exact `retryAfterSec` the operator owes: the whole seconds from the operator's clock read to the next 00:00 UTC, rounded up.

Non-goals: no change to the operator's limits or its answer, and no tolerance added to the assertion.

## Cause

**The test's expectation came from a later clock read than the operator's. The operator's answer is correct.**

- The operator computes `retryAfterSec` as `secondsToUtcMidnight(now())` when `DailyCaps` refuses (`apps/demo-cloud/src/limits.ts`). Its body and its `Retry-After` header carry the same value, and the test's header check at line 74 passed in the failing run.
- The test computed its expectation as `secondsToUtcMidnight(Date.now())` after the answer arrived. When a whole second passes between the operator's read and the test's, the ceiling drops by one, so the operator's value is one more than the test's. That matches every failure: received = expected + 1.
- Two tests share the pattern: `neutrality.operator-daily-cap` (funded deals) and "refuses new bytes over the cap…" (ciphertext bytes). Both failed in the natural loop below.
- No other test in the repository computes an exact expectation from a clock read made after the server's answer, by `git grep` over `*.test.ts` (inferred: a text search, not a proof). `worker.test.ts` compares with `Date.now()` under faked `Date`, so its reads are equal.

## Change

Test code only. No product code changes.

- A `pausableClock` in the test file goes to the world as its `now` option. Each of the two tests pauses it just before the refused request and resumes it after, then expects `secondsToUtcMidnight` of the paused time. The operator and the test now read one value, and the assertion stays exact.

## Acceptance criteria

- [x] The failure reproduces before the change, with a rate.
- [x] The expectation comes from the same clock read as the operator's answer.
- [x] The assertion stays exact: a server that answers one second more fails both tests.
- [x] 0 failures in a loop after the change, and the demo-cloud suite passes several times.

## Evidence

All runs on 2026-11-30, on one 8-core Mac shared with other sessions (measured). Each loop run is `pnpm exec vitest run apps/demo-cloud/src/limits.test.ts -t 'operator-daily-cap|ciphertext stored'`.

| Run | Concurrency | 1-minute load average at the end | Failures |
| --- | --- | --- | --- |
| Before: unchanged test | 8 | 51 | 3 of 400 (2 funded-deal, 1 ciphertext), each received = expected + 1 |
| Before: every 429 answer delayed past the next second boundary | 4 | 69 | 20 of 20, both tests each time |
| After: the fixed test | 8 | 132 | 0 of 400 |
| After: every 429 answer delayed past the next second boundary | 4 | 93 | 0 of 40 |

- The delay is a scratch vitest setup file that wraps `fetch` and, on a 429, waits until 5 ms past the next whole second. It pins the race the CI run hit (measured).
- **Mutation:** with `DailyCaps.refused` answering `secondsToUtcMidnight(this.now()) + 1`, both tests fail in 5 of 5 runs, for example `expected 15656 to be 15655`. Reverted (measured).
- **Clock behind the agent:** with the pause set to `Date.now() - 999`, so the operator's clock is up to 1 s behind the agent's signatures, both tests pass in 5 of 5 runs. Reverted (measured).
- `pnpm exec vitest run apps/demo-cloud`, 5 times: 19 files passed, 7 skipped; 252 tests passed, 2 expected fail, 22 skipped, each time (measured).
- `pnpm typecheck` and ESLint on the changed file pass (measured). The full `pnpm verify` was not run: kind 4 names the package's tests, and CI is the gate.

## Decisions

- **Pause the operator's clock instead of bracketing the request.** A bracket (a clock read before and after) would allow a range of values whenever the request crosses a second. Pausing the injected clock gives one value both sides read, so the check stays an exact equality.
- **Fix both tests.** The ciphertext test had the same race and failed in the loop too.

## Handoff

The pull request waits for CI. The coordinator merges it. No deploy: the change is test code. To repeat the loop, run the command above that many times at the concurrency shown.
