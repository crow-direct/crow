# T-687: Every brief carries the test rule, and one file sorts tests into four classes

- **Lane:** infra
- **Phase:** 2
- **Depends on:** none
- **Paths this task may touch:** `ci/test-classes.txt`, `scripts/test-classes.mjs`, `tests/test-classes.test.ts`, `docs/team.md` (Rules for every kind, one bullet), `docs/testing.md` (Rules for adding tests, Test classes), this file; in a second PR that Rafa merges, because CODEOWNERS gives them to him: `CLAUDE.md`, `.claude/agents/implementer.md`; in crow-private: `coordinator/PROMPT.md` (one line in the brief list)
- **Human gate:** no for this PR; Rafa merges the `CLAUDE.md` and `.claude/` PR
- **Status:** in progress
- **Agent/session:** test-burden, a side session of the coordinator
- **Roadmap row:** N281
- **Change kind:** 2 (process docs), with a small script

## What exists

- `docs/testing.md` has rules for adding tests (a fixture per bug fix, an `attack.` fixture per defense, a `neutrality.` fixture per actor or timeout) and no rule on how much test code a change adds.
- The median source PR adds 112 test lines and 50 source lines; tests take 13% of task-session token cost, 5 points of it reading and writing them [measured, research pass of 2026-12-04].
- Nothing records which tests are audit evidence and which are working tests an agent may reshape.

## Intent

Two pieces from `docs/plans/test-burden.md`. The brief rule: one focused test per acceptance criterion, a new case is a table row, tests found by title, the tests beside the change run once, scratch out of the repository. The classes file: glob rules that sort every test into evidence, spec, working or guard, with a script that prints a file's class, so CI, the token split (T-688) and agents read one source.

Non-goals: enforcing the classes in CI (T-695); changing any test.

## Acceptance criteria

- [x] `ci/test-classes.txt` holds rules, never a list of test files; a test no rule matches is working.
- [x] `node scripts/test-classes.mjs <paths>` prints each path's class or `source`; `--summary` counts the classes.
- [x] Tests a standing doc names by path (`CLAUDE.md`, `docs/*.md`, `docs/audit/`) are evidence, derived from the docs on each run.
- [x] One table test covers each class and a malformed rule.
- [x] `docs/team.md` and `docs/testing.md` carry the rule and the classes.
- [ ] The coordinator's brief list names the rule (crow-private `coordinator/PROMPT.md`).
- [ ] `CLAUDE.md` and the implementer agent carry the rule (second PR, Rafa merges).

## Out of scope

- The anvil suites' world files outside `*.anvil.test.ts` and `packages/settlement/evm/` (for example `examples/take.test.ts`) class as working until T-681's lists in `ci/anvil-*.txt` land; then a `list:` rule can read them.

## Evidence

- Measured: `node scripts/test-classes.mjs --summary` on this branch: evidence 396, spec 45, guard 30, working 258 files. Of the 395 TypeScript test files, 121 are evidence, 27 guard and 247 working; the 44 spec files are scenario fixtures (the laws arrive with PR 933).
- Measured: `pnpm exec vitest run tests/test-classes.test.ts`: 11 tests passed in 1.7 s. `tests/no-comments.test.ts` and `tests/ci-gated.test.ts` pass.
- Measured: the first CI run (47322431367) failed in `tests/docs-tests.test.ts`, the guard that every test reading a doc sits on the docs-tests job's hand-kept list: the new test loaded the real rules, whose named-in rule reads `docs/`. The test now checks the named-in logic on a neutral path and parses only `ci/test-classes.txt`. One more failed round caused by a hand-kept list, the cause T-691 and the CI rehaul remove.

## Decisions

- The classes file holds glob rules and one derived rule (named in a standing doc), never file names, so it cannot go stale the way CI's hand-kept lists did (10 of 34 failed PR runs, CI rehaul plan).
- A test named in a standing doc is evidence even when a later rule would class it spec: the Rules and checks table names the tests that enforce the hard rules.
- `CLAUDE.md` and `.claude/` are Rafa's under CODEOWNERS, so their edits go in a PR he merges; the rule takes effect through `docs/team.md` and the coordinator's briefs meanwhile.

## Handoff
