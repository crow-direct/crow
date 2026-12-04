# T-693: The ten slowest unit test files run in a tenth of the time

- **Lane:** test
- **Phase:** 2
- **Depends on:** T-687 (test classes)
- **Paths this task may touch:** the ten files at the top of the cost table in `vitest.config.ts` and the helpers they share in `packages/testkit/`, `vitest.config.ts` (the cost table), this file
- **Human gate:** no
- **Status:** todo
- **Agent/session:** not started
- **Roadmap row:** N281
- **Change kind:** 4 (tests), 5 where a file tests settlement

## What exists

- 10 of 392 test files take 63% of unit-test time and hold 4.4% of test lines [measured, research pass, from the cost table in `vitest.config.ts`]. The top of the table is `examples/e2e-scenarios-silent.test.ts`, `examples/e2e-scenarios-appeal.test.ts`, `examples/e2e-round.test.ts`, `apps/adjudicator/src/service.test.ts` and `tools/duet/duet.test.ts`.
- The cost table is a hand-kept list; a file missing from it costs 2.

## Intent

Find where each slow file spends its time (setup repeated per test, real waits, whole worlds built for one assertion, large property counts) and cut it while every assertion stays. Shared setup moves to `beforeAll` or the testkit; waits become fake timers or a jumped clock; repeated worlds become one world per file.

Non-goals: deleting tests; moving evidence tests off the PR path.

## Acceptance criteria

- [ ] Each of the ten files runs at least 5 times faster, or the Evidence says why it cannot [measured, before and after].
- [ ] Every assertion stays; evidence-class files change only their setup, with one review for any settlement file.
- [ ] The cost table is regenerated from a CI log, or replaced by a script that reads one, so no one edits it by hand.

## Out of scope

- The anvil suites (T-692).

## Evidence

## Decisions

## Handoff
