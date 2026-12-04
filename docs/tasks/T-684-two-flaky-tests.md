# T-684: Three intermittent test failures have a cause and a fix

- **Lane:** settlement, examples
- **Phase:** 2 (roadmap stage 2)
- **Depends on:** T-325, T-635, T-640
- **Paths this task may touch:** `contracts/script/deploy-sepolia.sh` (the receipt read in `settle_send`), `packages/settlement/evm/deploy-script.test.ts`, `examples/deal-record.test.ts`, `examples/buyer-signer-outcome.test.ts`, this file. Not `ci.yml`, `package.json`, `site/`, `scripts/`, `.githooks/` or `dependency-scan.yml` (T-680 to T-683, T-685).
- **Human gate:** no
- **Status:** in review
- **Agent/session:** a side session of the CI rehaul coordinator, 2026-12-04
- **Roadmap row:** N173
- **Change kind:** 5, settlement code (the deploy script and its test), with test-only changes in `examples/`

## What exists

The CI review (crow-ops-private `roadmap/plans/2026-12-04-ci-rehaul.md`, draft PR 931) found tests that failed once and passed on a later commit with no related change:

1. `packages/settlement/evm/deploy-script.test.ts`, "deploys the five contracts with the beacon margin of 29 s and writes the record": run 46387907654 (2026-11-30, branch t-634-agg-7, at c175b7e8). stderr held "forge create DrandQuicknetBeacon at nonce 2 failed (exit 1): Error: contract was not deployed", then the script's line that it took the creation from the chain.
2. `examples/deal-record.test.ts`, "retries a 429 and a 500 on the events read, and the refund is in the record": run 46434722173 (2026-11-30, branch t-638-sync-v0.20011, at 9e6432fb). The 429 pass read `outcome: null` with `refundedTo` set.
3. `examples/buyer-signer-outcome.test.ts`, "one operator with a fast clock does not report the missed deadline early (finding 3)": run 47313738016 (2026-12-04, job test 2/4, PR 938, which changes only `scripts/id-check.mjs`). "expected [ 'refunded' ] to deeply equal [ 'deliverBy-passed', 'refunded' ]". Added to this task by the coordinator on 2026-12-04.

Two earlier tasks traced the first two, after the failing runs:

- T-635 (PR 856, merged 2026-11-30 at 10:39 UTC; run 46387907654 started at 09:09 UTC): anvil 1.0.0 lists a mined transaction in its block while its receipt still reads null; forge 1.0.0 turns that one null read into "contract was not deployed". The script's recovery (`settle_send`, T-410) then takes the creation from the chain. T-635 changed the happy-path test to accept exactly that recovery on stderr.
- T-640 (PR 867, merged 2026-11-30 at 14:43 UTC; run 46434722173 started at 14:03 UTC): the test's `deal()` returned before the refunded deal's appeal expiry landed. When the expiry landed between the two operators' state reads, `appealState` split (`none` against `expired`), the outcome section disagreed and `row.outcome` read null. T-640 made `deal()` wait until the state lists no `appealBy`.

Neither failing commit holds its fix (`git merge-base --is-ancestor`).

## Intent

Check that each fix closes its race under load, close what is left open, find the third test's cause, and show 20 or more consecutive passes of each test under the same load. Prefer fixes that remove a race or code over fixes that add guards or waits (Rafa, 2026-12-04, for the CI rehaul).

- **Deploy: the script's recovery could land in the window it recovers from.** `settle_send` read the found transaction's receipt once, with `cast receipt --async`. If anvil's window, or a load-balanced Sepolia RPC whose nodes trail each other, is still open at that read, the deploy stops with "no receipt for <tx>" and names orphans, although the creation was mined. That read now goes through the script's existing `read_retry`, as its receipt reads at the finality check already do. This is product code; the change is one word.
- **Deal record: `deal()` gave up silently.** T-640's wait stopped after 100 polls (10 s) and returned anyway, so a slow appeal expiry would again reach the record mid-change and fail as a misleading assertion. The loop now has no counter: the hook's existing 60 s limit bounds it and names a hook timeout if it is ever reached.
- **Buyer signer: the test moved the clock at an arbitrary point of the signer's poll.** Per T-325's review (finding 3), the slowest operator clock decides the `deliverBy-passed` report and the fastest decides the reclaim, which settlement refuses while early. With operator A's clock 1 h ahead, every poll before the deadline reads both clocks, reports nothing, and sends a reclaim to A and then to B; both refuse. When `world.advance` landed after a poll's clock read and before its reclaim reached an operator, that reclaim succeeded, the next poll saw `Refunded`, and the deadline report never came. The test now advances the clock from the `fetch` wrapper it already has, right after B refuses a reclaim, so the advance always falls between two polls. The signer is unchanged.

Non-goals: Foundry 1.3.0 or later in CI (removes forge's null-receipt failure at its source; a CI and toolchain change, kind 11, Rafa's); how `deal-record.ts` merges sections; the signer's report order; rerunning CI.

## Acceptance criteria

- [x] Each failure has a stated cause with evidence.
- [x] Each has a fix that a reproduction fails before and passes after.
- [x] 20 or more consecutive local passes of each test under CPU load.

## Evidence

Measured on this Mac (8 cores), 2026-12-04, anvil and forge 1.0.0. "Load" is the 1-minute load average each run logged. Other sessions held it between 170 and 440. From 10:15 to 11:26 UTC this task added 16 busy processes (`yes`); the coordinator then asked for them to stop, and later runs saw only the other sessions' load. The harnesses and logs are in `reports/scratch/` of this checkout, not committed.

**Deploy test (1)**

- **Cause** [measured by T-635, code read]: anvil 1.0.0's receipt window and forge 1.0.0's single receipt read, as T-635 states. The failing run's commit c175b7e8 predates T-635's test change. With that change, the happy-path test accepts exactly the recovery's two lines.
- **The recovery's own read** [measured, `deploy-script.test.ts`, new test "a creation whose receipt still reads null after the failed send…"]: a proxy holds the nonce-2 creation's receipt at null for 3 s from its first receipt read, and the forge stand-in reports that send as failed. Without the fix, the deploy stopped with "Error: tx not found" and "no receipt for 0xae26…", wrote no record and named orphans (2 of 2 runs, one with an earlier version of the proxy). With the fix it exits 0, takes the creation from the chain, and sends nothing again (3 of 3 runs).
- **Repeat runs** [measured]: `pnpm exec vitest run packages/settlement/evm/deploy-script.test.ts -t "deploys the five contracts with the beacon margin"`: 21 of 21 consecutive runs passed, 48 s to 172 s each, load 177 to 415. An earlier loop that also ran the new test passed its 1 run (309 s, load 325) and was stopped so each run deployed once.
- **The whole file** [measured]: 35 of 35 tests passed in 1,918 s (load above 300 by `uptime` before and after the run; inferred for the run itself).

**Deal-record test (2)**

- **Cause** [measured]: as T-640 states. A looped reproduction (`zz-t684-record.test.ts.txt`) builds refunded deals and reads each through the test's 429 proxy, with no added latency. With the wait as it was before T-640, 3 of 102 deals read `outcome: null` with `refundedTo` set and a split on `outcome`, CI's signature. 54 of 102 still had `appealState: none` when `deal()` returned (load 299 to 437).
- **Fix** [measured]: with T-640's wait, 0 of 100 deals split (load about 290). With this task's uncapped wait, 0 of 200 split over two runs (load 269 to 280); the longest wait for the expiry was 312 ms.
- **Repeat runs** [measured]: `pnpm exec vitest run examples/deal-record.test.ts`: 25 of 25 consecutive runs passed, 21 of 21 tests each, 58 s to 82 s, load 308 to 399.

**Buyer-signer test (3)**

- **Cause** [measured, code read]: `examples/buyer-signer.ts` `watch()` reads both clocks, then reports on the slowest and reclaims on the fastest. The test's `world.advance` could land between the two steps. Reproduction: the same test with the clock advanced from the `fetch` wrapper right after operator A refuses a reclaim (so B's reclaim, in the same poll, succeeds) failed 6 of 6 runs with CI's message, "expected [ 'refunded' ] to deeply equal [ 'deliverBy-passed', 'refunded' ]".
- **Fix** [measured]: the advance moves to right after operator B refuses, the poll's last request. `pnpm exec vitest run examples/buyer-signer-outcome.test.ts`: 22 of 22 consecutive runs passed, 9 of 9 tests each, 35 s to 51 s, load 303 to 441.

**Checks** [measured]: `pnpm typecheck` (`tsc -b`) passes. ESLint on the three test files has no findings. `bash -n` on the deploy script passes.

**Review** [measured]: one red-team review of the deploy-script change (kind 5): PASS, no blocking findings. It checked wrong creation, reorg and replacement, double send, hidden failure, RPC URL and key leaks, and T-410's red-team checks.

## Decisions

- **The deploy fix reuses `read_retry`.** The script already retries its finality receipt reads this way. A retried read of a transaction already found at the right nonce accepts nothing new: status, created address and creation code are still checked after it.
- **Fix the two example tests, not the tools.** The record and the signer each named what they saw. The record named a real disagreement between two operators that read a deal at different moments. The signer reported the refund it got after its reclaim succeeded. Each test moved, or read, the world at an arbitrary moment; each now moves it at a known point.
- **No longer timeouts and no retries in the tests.** `deal()` loses a counter; the buyer-signer test replaces an arbitrary `world.advance` with one tied to a request the signer always makes.

## Handoff

- Done: the three causes, reproductions, fixes and repeat runs, in 3 commits plus this file. The coordinator merges after CI.
- Not done, for the triage list:
  - Foundry 1.3.0 or later in CI and on the Mac removes forge's null-receipt failure at its source (foundry PR 10946). It is a CI and toolchain change, kind 11, Rafa's.
  - The deploy script's receipt read in `create()`, after forge succeeds or a creation is taken, is still a single try. On anvil a receipt that read once keeps reading. On a load-balanced Sepolia RPC it can still fail and name orphans (red-team note; there before this change).
  - The signer skips `deliverBy-passed` when the deadline passes between a poll's clock read and its accepted reclaim. It still reports the refund with `reclaimed: true`. Whether the signer should report the deadline then is a product question, not a test defect.
- Resume: the harnesses are `reports/scratch/zz-t684-*.test.ts.txt`; rename one to `.test.ts` under `examples/` or `packages/settlement/evm/` to run it.
