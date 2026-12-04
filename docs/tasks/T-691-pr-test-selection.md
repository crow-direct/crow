# T-691: Each PR runs the tests its changed files can reach; main and nightly run all

- **Lane:** infra
- **Phase:** 2
- **Depends on:** T-681 (CI test lists in `ci/*.txt`), T-687 (test classes), T-690 (tests from source)
- **Paths this task may touch:** `.github/workflows/ci.yml`, `ci/`, `scripts/select-tests.mjs`, `scripts/select-tests.test.mjs`, `scripts/deploy-lib.mjs` (the main-run check), `docs/testing.md` (CI layout), this file
- **Human gate:** yes, Rafa merges (change recipe 11)
- **Status:** todo
- **Agent/session:** not started
- **Roadmap row:** N281
- **Change kind:** 11 (CI)

## What exists

- The `changes` job skips whole jobs by path: docs-only PRs skip the heavy jobs; PRs that touch no chain-side path skip the contracts and anvil jobs. The anvil jobs ran on 26 of 40 PR runs [measured].
- A replay of 61 PRs with changed-package selection (`pnpm --filter "...[origin/main]"`) cut unit-test time by 32%; 46% of PRs still ran everything [measured, research pass].

## Intent

A PR runs the unit and anvil tests whose import graph holds a changed file, plus tests whose declared data inputs changed (contract artifacts, fixtures, schemas, config). A change to shared roots (lockfile, `tsconfig`, `vitest.config.ts`, `ci/`, the workflow) runs everything. Every push to `main` and every nightly run runs everything. A deploy refuses a commit whose `main` run has not passed, so a test that selection skipped is checked before anything ships.

Non-goals: selection for `forge test` and TLC (they keep their path rules); predictive or learned selection.

## Acceptance criteria

- [ ] `scripts/select-tests.mjs` prints the test files for a list of changed files; a table test covers a source change, a test change, a fixture change, a shared-root change and a docs change.
- [ ] Data inputs that imports do not show (contract artifacts, fixtures read by path, schemas) are declared in one file under `ci/`, by rule, never by listing test files.
- [ ] Anvil suites run per PR only when selected; `main` and nightly run all of them.
- [ ] Deploy scripts refuse a commit with no passed `ci` push run on `main`.
- [ ] A week of PR runs after the change: time to green and missed defects (a `main` failure that a PR run skipped) reported in Evidence.

## Out of scope

- The chain clock and anvil splits (T-692).

## Evidence

## Decisions

## Handoff
