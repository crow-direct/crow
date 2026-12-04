# T-706: CI cancels stale runs and skips chain jobs on merges that touch no chain code

- **Lane:** shipping (CI)
- **Phase:** 2 (roadmap stage 2)
- **Depends on:** none
- **Paths this task may touch:** `.github/workflows/ci.yml`, `scripts/metrics/ci-runs.mjs`, `tests/metrics/ci-runs.test.ts`, this file.
- **Human gate:** yes, `.github/`. Rafa approved both changes on 2026-12-04 ("yes fix"), relayed by the coordinator.
- **Status:** review
- **Agent/session:** the CI rehaul session, 2026-12-04
- **Roadmap row:** N173
- **Change kind:** 11, CI and repository settings

## What exists

- A newer push to a PR cancelled the older run, but a newer merge on `main` did not: each merge ran to the end.
- A push to `main` skipped forge and the anvil suites only when every changed file was a doc. Any other merge ran them: forge about 11 min, anvil world about 11 min, anvil settlement about 7 min [measured by the coordinator, 2026-12-04].

## Intent

1. One concurrency group per workflow, event and PR number or ref, with `cancel-in-progress: true`. A newer push to a PR, or a newer merge on `main`, cancels the older run. The event is part of the group, so a merge never cancels the nightly run.
2. A push to `main` applies the same path patterns a PR uses: forge runs only when `contracts/`, `fixtures/beacon/`, `.gitmodules` or `ci.yml` changed; the anvil suites only when a chain-side path changed. A compare that cannot be read, or that may be cut off at 300 files, runs everything.
3. A nightly run at 03:00 UTC on `main` runs every job: it has no file list, so nothing skips, and the model check runs its full liveness configs. It also refreshes the forge build cache.
4. PRs keep today's behaviour, including "must not skip" for the anvil suites, with one narrowing: the chain patterns count `.github/workflows/` and `.github/actions/`, not all of `.github/`, so a CODEOWNERS-only change no longer starts forge and the anvil suites (PR 953 ran anvil for that reason).
5. `scripts/metrics/ci-runs.mjs` keeps the same patterns, and `tests/metrics/ci-runs.test.ts` checks that `ci.yml` holds the chain, formal and contracts patterns exactly.

## Acceptance criteria

- [ ] A push to `main` that touches only `site/` skips forge and the anvil suites, and `check` passes.
- [ ] A scheduled run starts every job.
- [ ] A PR that touches `examples/` still runs the anvil suites.

## Evidence

Measured on this Mac, 2026-12-04: the `changes` step, extracted from `ci.yml` and run with a stub that returns a given file list, gives:

| Event | Files | code | chain | formal | contracts |
| --- | --- | --- | --- | --- | --- |
| push | `docs/x.md`, `README.md` | true | false | false | false |
| push | `site/build.mjs` | true | false | false | false |
| push | `packages/settlement/evm/a.ts` | true | true | false | false |
| push | `contracts/src/A.sol` | true | true | false | true |
| push | `formal/Holdback.tla` | true | false | true | false |
| schedule | none | true | true | true | true |
| pull_request | `docs/x.md` | false | false | false | false |
| pull_request | `site/build.mjs` | true | false | false | false |
| pull_request | `examples/take.ts` | true | true | false | false |
| pull_request | `.github/CODEOWNERS` | true | false | false | false |
| pull_request | `.github/workflows/walkthrough.yml` | true | true | false | false |

`tests/metrics/ci-runs.test.ts` passes, 10 of 10.

## Handoff

The first nightly run after the merge shows whether every job ran; the coordinator checks it the next morning.
