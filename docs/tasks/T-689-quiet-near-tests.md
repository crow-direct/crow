# T-689: Agents run the tests beside a change once, quietly

- **Lane:** infra
- **Phase:** 2
- **Depends on:** T-687 (test classes), T-685 (precheck and pre-push hook)
- **Paths this task may touch:** `package.json` (one script), `scripts/near-tests.mjs`, `scripts/near-tests.test.mjs`, `scripts/precheck.mjs` if T-685 has landed, `.claude/commands/verify.md`, `docs/team.md` (Rules for every kind, one line), `scripts/test-tokens.mjs` (its push classification only), this file
- **Human gate:** no
- **Status:** todo
- **Agent/session:** not started
- **Roadmap row:** N281
- **Change kind:** 4 (tooling)

## What exists

- `/verify` tells an agent to run "that package's tests" with `pnpm exec vitest run <paths>`. Agents choose the paths and read the full reporter output.
- Running tests is 8 of the 13 points of task-session token cost [measured, research pass of 2026-12-04]: each run is a model call at the session's full context, and its output stays in every later call.
- T-685 adds `pnpm precheck` and a pre-push hook that runs the typecheck.

## Intent

One command, `pnpm t`, runs the tests the change can reach and nothing else: `vitest related` over the files changed against `origin/main`, plus the test files changed directly. It writes the full output to `reports/scratch/near-tests.log` and prints one line on a pass (files, tests, seconds), or on a failure only the failing tests' names and first assertion lines, capped at 40 lines, with the log path. Agents run it once before pushing. CI runs everything else.

Non-goals: selecting tests in CI (T-691); running anvil or forge locally; a watch mode.

## Acceptance criteria

- [ ] `pnpm t` on a change to one package's source runs only the tests that import it, directly or through other modules, and the changed test files.
- [ ] A pass prints one line; a failure prints at most 40 lines and the log path; the exit code matches vitest's.
- [ ] Evidence-class tests the change reaches run too; the command never skips a reachable test.
- [ ] `/verify` and the brief rule name `pnpm t` as the local check for code kinds 3 to 5.
- [ ] If the pre-push hook runs `pnpm t`, `scripts/test-tokens.mjs` counts `git push` calls as test runs, so the token split stays honest.
- [ ] One table test covers: no change, a source change, a test change, a failure.

## Out of scope

- Gofer's equivalent (T-697).

## Evidence

## Decisions

## Handoff
