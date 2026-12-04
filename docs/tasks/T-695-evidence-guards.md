# T-695: Agents cannot hand-edit a snapshot or delete evidence silently

- **Lane:** infra
- **Phase:** 2
- **Depends on:** T-687 (test classes), T-685 (precheck)
- **Paths this task may touch:** `.claude/settings.json` (one deny rule), `scripts/evidence-check.mjs`, `scripts/evidence-check.test.mjs`, `scripts/precheck.mjs`, `.github/workflows/ci.yml` (one step), `docs/team.md` (Rules and checks, one row), this file
- **Human gate:** yes, Rafa approves the settings change and merges the CI change, each on its own
- **Status:** todo
- **Agent/session:** not started
- **Roadmap row:** N281
- **Change kind:** 11 (CI and settings)

## What exists

- `pnpm snap` writes the `.expect.md` snapshots; nothing stops a hand edit.
- When 2025 Claude models cheated on tests that conflicted with the task, they mostly edited the tests; read-only tests blocked that [documented, ImpossibleBench].
- Claude Code deny rules cover its file tools and recognised shell commands; only the sandbox binds a script [documented].

## Intent

Two guards. A deny rule in `.claude/settings.json` refuses `Edit` and `Write` on `**/*.expect.md`. A check in `pnpm precheck` and CI fails a branch that deletes or weakens lines in evidence-class tests (by `ci/test-classes.txt`) unless a commit carries an `Evidence-change: D<n>` trailer naming a recorded decision. Adding evidence cases stays free.

Non-goals: a lock that a determined agent cannot bypass (it needs a bot identity with CODEOWNERS; that waits for its trigger).

## Acceptance criteria

- [ ] The deny rule refuses a hand edit of a snapshot in a session; `pnpm snap --update` still writes it.
- [ ] The check fails a test branch that deletes an assertion line from an evidence test, and passes it once a commit names a decision.
- [ ] Rafa's approval of each part is quoted with its date here.

## Out of scope

- Protecting working or spec tests.

## Evidence

## Decisions

## Handoff
