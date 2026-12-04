# T-698: The four test-burden metrics come from scripts and show on Crow Control

- **Lane:** infra, with a Crow Control part in crow-private
- **Phase:** 2
- **Depends on:** T-688 (token split), T-681 (`scripts/metrics/ci-runs.mjs`)
- **Paths this task may touch:** `scripts/metrics/test-lines.mjs`, `scripts/metrics/flaky-runs.mjs`, their tests, `scripts/metrics/ci-runs.mjs` (time to green), in crow-private: `control/` (one data reader and one panel); this file
- **Human gate:** no
- **Status:** todo
- **Agent/session:** not started
- **Roadmap row:** N281
- **Change kind:** 3 (console) and 4 (scripts)

## What exists

- The research pass measured the four metrics once, by hand-run scripts in a scratch folder.
- Crow Control shows tokens per change as the month's tokens divided by merges, with no test split.

## Intent

Each metric has a script that reads its primary source and prints a weekly number per repository: the token share from T-688, test lines per source PR from git, the flaky-run rate from CI runs and their next runs, and time to green from `ci-runs.mjs`. Crow Control reads their output and shows each against its target from `docs/plans/test-burden.md`, with no interpretation.

Non-goals: alerts; budgets inside briefs.

## Acceptance criteria

- [ ] Each script prints its number for a week and a repository, and a table test covers its counting rule.
- [ ] Test lines count by `ci/test-classes.txt`, with snapshots and evidence lines reported apart.
- [ ] Crow Control shows the four numbers and their targets; missing data shows as missing.
- [ ] The first weekly review's numbers are in Evidence.

## Out of scope

- Changing the cost collector, which needs Rafa's approval.

## Evidence

## Decisions

## Handoff
