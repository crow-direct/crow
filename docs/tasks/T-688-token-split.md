# T-688: Each change shows how much of its token cost went to tests, by class

- **Lane:** infra
- **Phase:** 2
- **Depends on:** T-687 (`ci/test-classes.txt`)
- **Paths this task may touch:** `scripts/test-tokens.mjs`, `tests/test-tokens.test.ts`, `docs/testing.md` (one line), this file
- **Human gate:** no
- **Status:** in progress
- **Agent/session:** test-burden, a side session of the coordinator
- **Roadmap row:** N281
- **Change kind:** 4 (tooling)

## What exists

- Crow Control shows tokens per change as the month's Claude Code tokens divided by merges. The cost collector (crow-private `costs/scripts/sources/claude-code.mjs`) reads usage fields only, and changing it needs Rafa's approval.
- The research pass of 2026-12-04 measured tests at 13% of task-session token cost with scripts in a scratch folder that no one can rerun from the repository.

## Intent

`node scripts/test-tokens.mjs` reads the local Claude Code transcripts of this repository's sessions (and of other checkouts named with `--repo`), and prints tests' share of task-session token cost: run, read and write, by test class, pooled, per session at the 50th and 90th percentiles, and per change. A change is the task ID in the session's branch (`t-688-…`) or at the start of an agent's description. It reads usage numbers, tool names, file paths and commands; it prints totals only and copies no message content. `--json` gives the same numbers to T-698 and Crow Control.

Non-goals: changing the cost collector; cloud sessions, which leave no local transcript.

## Acceptance criteria

- [x] A model call's cost, at list price with 5-minute and 1-hour cache writes priced apart, is split evenly across the tool calls it issued; a call with no tool counts as talk.
- [x] Test files are classed by `ci/test-classes.txt` of the checkout the script runs from; a repository without the file shows its tests as unclassed.
- [x] Paths resolve against each call's working directory, and worktrees under `.claude/worktrees/` and `.worktrees/` count as their repository; `reports/` counts as outside.
- [x] `git push` and `pnpm precheck` count apart from test runs, so T-689 can move them into test runs if the hook starts running tests.
- [x] One table test covers the categories; one test builds a transcript folder and checks the grouping by task and the shares.

## Out of scope

- Budgets and the Crow Control panel (T-698).

## Evidence

- Measured: `node scripts/test-tokens.mjs --days 7 --repo crest=<Vault checkout> --repo gofer=<Gofer checkout>` on 2026-12-04, about 110 s: tests take 10.5% of task-session token cost (run 7.2%, read 2.0%, write 1.4%), 11.7% per session at the median and 25.0% at the 90th percentile, over 42 task sessions of 75. By class: working 1.7%, evidence 1.2%, guard 0.2%, spec 0.1%. All sessions: 8.6% of 2,030 USD at list price.
- Inferred: the research pass's 13% counted `packages/testkit`, test helpers and every fixture as tests, and priced every cache write at 1.25 times input. This script follows `ci/test-classes.txt` and prices 1-hour cache writes at 2 times input. Its 10.5% is the baseline for the under-2% target.
- Measured: `pnpm exec vitest run tests/test-tokens.test.ts tests/test-classes.test.ts`: all passed; `pnpm typecheck` and eslint clean.

## Decisions

- The script lives outside the cost collector, so it needs no approval of a cost module; Crow Control can read its `--json` later (T-698).
- A call that names test and source files counts half to tests, as the research pass did.

## Handoff
