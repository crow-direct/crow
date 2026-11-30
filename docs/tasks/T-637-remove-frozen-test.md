# T-637: Remove the T-478 frozen-paths test

- **Lane:** test
- **Phase:** 2
- **Depends on:** none
- **Paths this task may touch:** `apps/own-seller/src/frozen.test.ts`, its exemption in `tests/ci-gated.test.ts`, this file
- **Human gate:** no
- **Status:** in review
- **Agent/session:** N263 comment strip session, 2026-11-30; branch `t-637-remove-frozen-test`
- **Roadmap row:** none

## What exists

`apps/own-seller/src/frozen.test.ts` (T-478) checks that a branch's diff from `origin/main` changes nothing under `apps/hosted-sellers/`, `packages/`, `examples/seller-adapter-core.ts` and `examples/seller-adapter-api.ts`. Its own header gives the reason: T-478's second seller shell lived in new paths, so the pilot's hosted sellers stayed unchanged during that branch (D72 to D75). T-478 merged long ago.

## Intent

Remove a test that guarded one finished branch and now fails on every other branch.

- It fails locally on any branch that changes `packages/`. PR 853 (agg-7) and PR 854 (T-636) both fail it (measured, 2026-11-30).
- CI never runs it: the test jobs check out one commit with no `main`, so it is skipped (inferred from its skip condition; PR 853's CI passed).
- Non-goals: no other test changes.

## Acceptance criteria

- [x] The test file is gone. Only dated task records (T-478, T-616, T-619) name it, and those stay as history.
- [x] The other own-seller tests pass.
- [x] `tests/ci-gated.test.ts` no longer exempts the removed file, and passes (2 tests, measured).

## Evidence

- Commands run and results: `vitest run apps/own-seller` without the removed file, in the T-636 worktree, whose own-seller files match main apart from comments: 3 files, 13 tests passed (measured).
- Snapshot diffs: none.

## Decisions

- Removed rather than narrowed: freezing `packages/` against main contradicts every later task that changes a package. The seller Worker's own pin (`examples/seller-worker-pin.ts`, checked by `site/check.mjs`) still catches a change to the code a seller's Worker runs.

## Handoff

Done when the pull request merges. Nothing remains.
