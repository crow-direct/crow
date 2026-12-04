# T-692: The anvil suites jump the chain clock and run in parallel jobs

- **Lane:** settlement
- **Phase:** 2
- **Depends on:** T-681 (anvil lists in `ci/*.txt`)
- **Paths this task may touch:** `apps/demo-cloud/test/anvil.ts`, `apps/demo-cloud/src/timeouts.anvil.test.ts`, `apps/demo-cloud/src/one-world.anvil.test.ts`, `apps/demo-cloud/src/registration.anvil.test.ts`, `packages/settlement/evm/sync.test.ts`, `packages/settlement/evm/deploy-script.test.ts`, `packages/settlement/evm/attack-t230.test.ts`, `packages/settlement/evm/test-world.ts` or its equivalent helper, `ci/anvil-*.txt`, `.github/workflows/ci.yml` (the anvil matrix), this file
- **Human gate:** yes, Rafa merges the `.github/` change (change recipe 11)
- **Status:** todo
- **Agent/session:** not started
- **Roadmap row:** N281
- **Change kind:** 5 (settlement tests), with one red-team review, and 11 for the matrix

## What exists

- In run 144991009501 the world suite took 512 s, of which `timeouts.anvil.test.ts` took 476 s over 4 tests [measured]. Its tests start anvil with `blockTimeSec: 1` and wait for real deadlines (offers expiring in 15 to 30 s, judging windows of 5 to 25 s), polling with `sleep(250)` for up to 240 s.
- In run 144991009511 the settlement suite took 307 s; `sync.test.ts`, `deploy-script.test.ts` and `attack-t230.test.ts` took 184 s, 182 s and 169 s [measured].
- These are evidence tests (neutrality and attack fixtures among them).

## Intent

Time-bound tests move the chain's clock forward (`evm_increaseTime` and `evm_mine`, or anvil's timestamp controls) and give the operators the same clock, instead of waiting. Every assertion stays as written. The slowest files split into parallel CI jobs by test name, from a rule in `ci/`, so no job runs more than about 60 s of tests.

Non-goals: removing or merging tests; changing a deadline the tests assert.

## Acceptance criteria

- [ ] Find the clock each operator and the world read for timeouts; the tests drive that clock and the chain's together, or the task stops and says why it cannot.
- [ ] `timeouts.anvil.test.ts` runs in under 60 s locally with every assertion unchanged [measured].
- [ ] No anvil CI job runs more than 90 s of tests [measured, job step times].
- [ ] One red-team review confirms that each changed test still reaches the operator's own timeout path, with no new shortcut; Critical and High findings fixed.
- [ ] The run-twice check (T-694) shows no new differing test in these files.

## Out of scope

- Selecting anvil suites per PR (T-691).

## Evidence

## Decisions

## Handoff
