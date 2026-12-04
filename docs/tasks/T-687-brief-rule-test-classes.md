# T-687: One file sorts tests into four classes, and agents get the test rule

- **Lane:** infra
- **Phase:** 2
- **Depends on:** none
- **Paths this task may touch:** `ci/test-classes.txt`, `scripts/test-classes.mjs`, `tests/test-classes.test.ts`, this file; `CLAUDE.md` and `.claude/agents/implementer.md` in a PR Rafa merges (CODEOWNERS); crow-private `coordinator/PROMPT.md`
- **Human gate:** no; Rafa merges the `CLAUDE.md` PR
- **Status:** in progress
- **Agent/session:** test-burden, a side session of the coordinator
- **Roadmap row:** N281
- **Change kind:** 2 (process), with a small script

## Intent

Glob rules in `ci/test-classes.txt` sort every test into evidence, spec, working or guard; `scripts/test-classes.mjs` prints a file's class, so CI, the token split (T-688) and agents read one source. The rule (one focused test per acceptance criterion, a new case is a table row, evidence opened only on a failure) lives in `CLAUDE.md` and the coordinator's briefs.

## Acceptance criteria

- [x] Rules only, never a list of test files; a test no rule matches is working; tests a standing doc names by path are evidence.
- [x] One table test covers each class and a malformed rule.
- [x] The coordinator's briefs carry the rule (crow-private 5165a5b).
- [ ] `CLAUDE.md` and the implementer agent carry it (PR 943, Rafa merges).

## Evidence

- Measured: `node scripts/test-classes.mjs --summary`: evidence 396, spec 45, guard 30, working 258 files; of 395 TypeScript test files, 121 evidence, 27 guard, 247 working.
- Measured: the first CI run (47322431367) failed in the docs-tests guard, a hand-kept list, because the test loaded rules that read `docs/`; the test now reads only `ci/test-classes.txt`.

## Handoff

- World anvil files outside `*.anvil.test.ts` class as working until T-681's `ci/anvil-*.txt` lists land; then add a rule that reads them.
