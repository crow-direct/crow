# T-694: PR runs use seeds fixed by the commit; a flaky test gets 72 hours

- **Lane:** infra
- **Phase:** 2
- **Depends on:** the CI rehaul's nightly workflow (`docs/plans/ci-rehaul.md`, recommendation 9), T-684 (the two open flaky tests)
- **Paths this task may touch:** `vitest.config.ts` or a setup file (the fast-check seed), `contracts/foundry.toml` (a `ci` profile seed), the nightly workflow file, `tests/flaky.json`, `tests/flaky.test.ts`, `docs/testing.md`, this file
- **Human gate:** yes, Rafa merges the `.github/` change (change recipe 11)
- **Status:** todo
- **Agent/session:** not started
- **Roadmap row:** N281
- **Change kind:** 11 (CI)

## What exists

- 3 of 154 PR runs failed on a flaky test (1.9%) [measured, CI rehaul plan]. The oracles pilot ran the 25-file EVM suite twice on unchanged code and found 100 of 349 tests differing in outcome or traced coverage, not split between the two [measured by the pilot].
- The SimChain properties use a fixed seed; other property tests and forge fuzzing pick their own.

## Intent

On a PR every random input comes from a seed derived from the head commit and printed in the log, so a rerun of the same commit gives the same result and a failure reproduces. The nightly run uses random seeds at full counts and runs the EVM and anvil suites twice. A test that differs between runs, or fails a PR and then passes on an unrelated commit, gets an entry in `tests/flaky.json` with a task number and a deadline 72 hours out; a guard fails once the deadline passes. A working test past its deadline is fixed or deleted. An evidence test is fixed and never leaves the PR path.

Non-goals: lowering any count; a standing quarantine.

## Acceptance criteria

- [ ] fast-check and forge fuzz take the commit-derived seed on PRs and print it.
- [ ] The nightly run splits outcome differences from coverage differences and opens one task per differing test.
- [ ] `tests/flaky.json` and its guard exist; an entry past its deadline fails CI with the fix command.
- [ ] After two weeks, the flaky-run rate over PR runs is reported in Evidence [measured, T-698].

## Out of scope

- Root-causing today's two flaky tests (T-684).

## Evidence

## Decisions

## Handoff
