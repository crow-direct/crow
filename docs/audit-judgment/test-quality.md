# Test quality of the verdict engine

**Of the 128 judgment mutants, 101 had run when this page was written: 99 were killed, 1 survived and 1 no longer applied; both are repaired here and killed. Of the 80 adjudicator mutants, 10 had run and all were killed. The rest were still running: the machine was shared with other test campaigns.** This page says what tests exist, what the review of 2026-12-22 added, what the two mutation scripts measure, and what they do not.

Labels: **measured** (produced by the named command), **documented** (stated in the doc cited), **inferred** (concluded from reading). Figures are of `e562f1c4` on 2026-12-22 unless a line says otherwise.

## The tests that exist

| Where | Test files | Kinds |
| --- | --- | --- |
| `packages/judgment/src/` | 42 | Unit tests per file; property tests with fast-check; red-team files (`redteam.test.ts`, `agg-7.redteam.test.ts`, `coded.redteam.test.ts`, `cut.redteam.test.ts`, `screen.redteam-t367.test.ts`, `served-model.redteam.test.ts`); heap and stack tests for the checks |
| `apps/adjudicator/src/` | 35 | The service against an in-process settlement (`_sim.ts`); fault tests (`judge-faults.test.ts`, `hung-read.test.ts`); red-team files for holds, deal keys, drand against the contract, the files lane, sealed terms and the verdict desk |
| `tools/verdict/` | 3 | The checker and its recovery paths, some on the built bundle |
| `apps/demo-cloud/src/` | `verdicts.test.ts`, `verdicts.redteam.test.ts`, `judges.test.ts`, `judges.redteam.test.ts`, `judged-cap.redteam.test.ts`, and two anvil tests | The routes, the limits and the judge-call budget; the anvil tests need a local chain and do not run in `pnpm test` |
| `packages/core/src/` | `signed-verdict.test.ts` and the EIP-712 vector tests | The signed verdict; digests against the contract's vectors |

No test calls a model. Providers are fake (`packages/judgment/src/providers/fake.ts`), recorded (`recorded.ts`) or scripted per test.

## What the review added

Four passes wrote 26 test files, named `*.audit-a.test.ts` to `*.audit-d.test.ts`, beside the code they test. Two kinds of test are in them:

- **`holds: ...`** pins a property the pass confirmed. [`invariants.md`](invariants.md) maps each property to its file.
- **`open VJ-n: ...`** is written with `it.fails`. It asserts the safe behaviour for an open finding of [`known-issues.md`](known-issues.md), so it fails today, which `it.fails` reports as a pass. When someone fixes the finding the suite turns red at that test, and the fix changes it to a plain test.

Findings that are fixed have their tests in the fix's own pull request, written to fail before the fix and pass after it:

| Finding | Pull request | Test file | Before the fix | After |
| --- | --- | --- | --- | --- |
| VJ-1 | crow#1441 | `apps/adjudicator/src/one-turn.test.ts` | 4 of 5 fail | 5 pass [measured] |
| VJ-2 | crow#1444 | `packages/judgment/src/checks/csv-ragged.test.ts` | 3 of 5 fail | 5 pass [measured] |
| VJ-3 | crow#1448 | `packages/judgment/src/checks/json-repeated-key.test.ts` | the file does not load: the reader it tests does not exist; the review's 5 tests of the same behaviour failed | 12 pass [measured] |
| VJ-4, VJ-5, VJ-6 | crow#1443 | `apps/adjudicator/src/verdict-desk-stops.test.ts` | 4 of 6 fail | 6 pass [measured] |
| VJ-20, VJ-21 | crow#1454 | `apps/adjudicator/src/verdict-desk-stops.test.ts` | 2 of 9 fail | 9 pass [measured] |
| VJ-17 | crow#1447 | `tools/verdict/retry-after.test.ts` | 6 of 10 fail | 10 pass [measured] |

**The files in numbers** [measured on 2026-12-22, `pnpm vitest run` on the 26 files]: 585 tests, 0 failures. 514 pass, 68 are `open VJ-n` tests that fail as `it.fails` expects, and 3 are the opt-in measurements below, skipped by default.

**Costly tests.** Two files do less unless `AUDIT_FULL=1` is set:

- `packages/judgment/src/aggregate-bounds.audit-a.test.ts`. By default it walks every pattern of 16 seat states over 3 seats and of 6 states over 5 seats, 23,744 patterns per rule, for all 6 decision rules and all 4 properties. With `AUDIT_FULL=1` it walks the 10 states over 5 seats, 208,192 patterns per rule: 62 s of processor time [measured]. The default leaves out, on 5-seat panels only, the states where a seat's label and score disagree and the middle scores.
- `packages/judgment/src/checks/budget-time.audit-b.test.ts`. Its three measurements of processor time (VJ-15) run only with `AUDIT_FULL=1`, because a time limit is not stable across machines; `tests/ci-gated.test.ts` lists the file for that reason. Measured with it on an Apple M1 Pro: 9,085 ms for the whole budget on 1 MiB of empty objects, 6,435 ms on empty arrays, 970 ms for the pattern engine's worst shape.

## Property-based and exhaustive tests

| Subject | File | Kind | Size |
| --- | --- | --- | --- |
| Every coded check gives the same outcome twice | `checks/determinism.audit-b.test.ts` | generated inputs | 14 check kinds, 1,500 cases each |
| The pattern engine against `RegExp` | `checks/safe-regex.audit-b.test.ts` | generated patterns | 6,000 |
| The JSON Schema subset against Ajv 2020-12 | `checks/json-schema.audit-b.test.ts` | generated schemas | 8,000 |
| Aggregation bounds and monotonicity | `aggregate-bounds.audit-a.test.ts` | exhaustive | 208,192 seat patterns per rule with `AUDIT_FULL=1` |
| The prompt's data position | `prompt-escape.audit-a.test.ts` | generated hostile texts | over 1,500 |
| Judge output parsers | `verdict-parse.audit-a.test.ts` | generated outputs | over 3,000 |
| `Decision` digests against the contract's vector | `packages/core/src/decision-binding.audit-c.test.ts` | cases, field by field | 59 tests |
| The keep, publish and sign order | [`model/`](model/README.md) | exhaustive within its constants | 20 configs |

## Mutation

Two scripts hold fixed lists of mutants. Each mutant replaces one piece of text in one source file, runs the tests, and restores the file. A mutant is **killed** when a test fails and **survives** when none does.

| Script | Mutants | Tests run per mutant |
| --- | --- | --- |
| `packages/judgment/scripts/mutants.mjs` | 128, in groups: injection screen, two-family rule, invalid verdict to abstain, check order, integer thresholds, prompt placement, pinned models, transport, intake, seeded sampling, seat selection, registry | `packages/judgment`, or the named files for the sampling and seat groups |
| `apps/adjudicator/scripts/mutants.mjs` | 80, in groups: demo deliverable, key on takeover, seed for the role, drand, policy binding, and others | `apps/adjudicator` |

### The run of record

Started on 2026-12-22 at `e562f1c4`, each script in a checkout of its own, with `VITEST_MAX_WORKERS=2`:

```
VITEST_MAX_WORKERS=2 node packages/judgment/scripts/mutants.mjs
VITEST_MAX_WORKERS=2 node apps/adjudicator/scripts/mutants.mjs
```

| Script | Mutants | Run | Killed | Survived | Not applied | Not run yet |
| --- | --- | --- | --- | --- | --- | --- |
| judgment | 128 | 101 | 99 | 1 | 1 | 27 |
| adjudicator | 80 | 10 | 10 | 0 | 0 | 70 |

[measured at 22:50 by the machine's clock, from the lines the scripts print]

**Why the run is partial.** One judgment mutant took about 2.5 minutes and one adjudicator mutant about 6, because two other sessions ran contract campaigns on the same machine (load average over 300 on 8 cores). At that pace the two lists need about 5 and 8 hours. The runs were left going, split over three checkouts; the pull request that carries this page says how far they got. A figure on this page is a dated record: run the two commands above for the current one.

**Groups complete, all killed** [measured]: judgment: panel parameters (12), pinned models (4), transport (2), seat selection (7), registry (5).

**The two that were not killed, and what was done.**

| Mutant | Result | Why | Fix, in this pull request |
| --- | --- | --- | --- |
| seeded sampling: no head rows (`SAMPLE_HEAD = 0`) | survived | The test compared the first `SAMPLE_HEAD` rows with themselves, so 0 rows passed | `sample.test.ts` now also compares the first 20 rows by number. Rerun: killed, 1 test fails [measured] |
| intake: agreed format not bound at intake | not applied, 0 matches | The script's text was stale: the check moved into `refuseMime` | The script names the current text. Rerun: killed, 2 tests fail [measured]. The check itself was in place all along [inferred from reading `intake.ts`] |

Neither is a defect in the engine. The first was a weak assertion; the second was a mutant that had stopped measuring anything, which the script reports as "not applied" and counts with the survivors.

### What mutation does not measure here

- **The lists are hand-written.** They cover the defences their authors thought of. A defence with no mutant is not measured: the verdict desk (`verdict-desk.ts`), the checker and most of the coded checks' parsers have none.
- **A kill by any failing test counts.** The scripts do not say which test killed a mutant.
- **The review's findings were not found by mutation.** VJ-1, VJ-2 and VJ-3 are behaviours no listed mutant touches.

## What is not tested

- Anything in the Cloudflare Worker runtime: the tests run in Node.
- The engine against live models.
- Two processes on one store with real concurrency: the tests interleave promises in one process.
- The anvil tests were not run for this package.
