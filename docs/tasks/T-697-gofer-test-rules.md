# T-697: Gofer takes the brief rule, the test classes and quiet runs

- **Lane:** infra (Gofer repository, rafaeldavid/gofer)
- **Phase:** 2
- **Depends on:** T-687 (brief rule and classes), T-689 (quiet near tests)
- **Paths this task may touch:** in rafaeldavid/gofer: `CLAUDE.md` or its agent notes, `package.json` (one script), `ci/test-classes.txt`, a small runner script; in holdback: this file
- **Human gate:** no
- **Status:** todo
- **Agent/session:** not started
- **Roadmap row:** N281
- **Change kind:** 4 (tooling)

## What exists

- Gofer's PR runs take 59 s at the median; 2 of 30 failed [measured, 2026-12-04].
- Its tests live in `test/` and `redteam/`. The red-team tests are evidence; the oracle rematch of Gofer's PR 12 (session t-oracles-pilot) will show how much its laws cover.

## Intent

Gofer's agents follow the same rules as holdback's: one test per acceptance criterion, a new case is a table row, the red-team tests are evidence, and a quiet command runs the tests beside a change once. The token split (T-688) reads Gofer's sessions through the same classes file.

Non-goals: changing Gofer's CI.

## Acceptance criteria

- [ ] Gofer's agent instructions carry the brief rule.
- [ ] `ci/test-classes.txt` in Gofer classes `redteam/` and the red-team tests as evidence.
- [ ] A quiet test command prints one line on a pass and only failures on a failure.
- [ ] The cause of each of the 2 failed PR runs is named in Evidence.

## Out of scope

- Crow Vault (T-696).

## Evidence

## Decisions

## Handoff
