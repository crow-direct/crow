# Test quality of the verdict engine

**Every judgment mutant that still applies was run: 114 of 128, of which 113 were killed and 1 survived. The other 14, and 4 of the 80 adjudicator mutants, no longer apply to the source, so they measured nothing. Of the adjudicator mutants that apply, 33 of 76 had run when this page was written, all killed.** This page says what tests exist, what the review of 2026-12-22 added, what the two mutation scripts measure, and what they do not.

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

Four passes wrote 26 test files, named `*.audit-a.test.ts` to `*.audit-d.test.ts`, beside the code they test. After the independent review of this package, one more file came, `apps/adjudicator/src/cure-republish.audit-d.test.ts` (VJ-22), with the `open` tests of VJ-23 and VJ-24; the tests of VJ-15 and VJ-19 were rewritten to assert the safe behaviour with `it.fails`. Two kinds of test are in the 27 files:

- **`holds: ...`** pins a property the pass confirmed. [`invariants.md`](invariants.md) maps each property to its file.
- **`open VJ-n: ...`** is written with `it.fails`. It asserts the safe behaviour for an open finding of [`known-issues.md`](known-issues.md), so it fails today, which `it.fails` reports as a pass. When someone fixes the finding the suite turns red at that test, and the fix changes it to a plain test. The two tests of VJ-15 measure processor time, so they are written with `it.skipIf(!FULL).fails` and run only with `AUDIT_FULL=1`.

A finding with a fix has its tests in the fix's own pull request, written to fail before the fix and pass after it. crow#1441 and crow#1443 are merged; crow#1454 is open; crow#1444, crow#1448 and crow#1447 wait for a signed release:

| Finding | Pull request | Test file | Before the fix | After |
| --- | --- | --- | --- | --- |
| VJ-1 | crow#1441 | `apps/adjudicator/src/one-turn.test.ts` | 4 of 5 fail | 5 pass [measured] |
| VJ-2 | crow#1444 | `packages/judgment/src/checks/csv-ragged.test.ts` | 3 of 5 fail | 5 pass [measured] |
| VJ-3 | crow#1448 | `packages/judgment/src/checks/json-repeated-key.test.ts` | the file does not load: the reader it tests does not exist; the review's 5 tests of the same behaviour failed | 12 pass [measured] |
| VJ-4, VJ-5, VJ-6 | crow#1443 | `apps/adjudicator/src/verdict-desk-stops.test.ts` | 4 of 6 fail | 6 pass [measured] |
| VJ-20, VJ-21 | crow#1454 | `apps/adjudicator/src/verdict-desk-stops.test.ts` | 2 of 9 fail | 9 pass [measured] |
| VJ-17 | crow#1447 | `tools/verdict/retry-after.test.ts` | 6 of 10 fail | 10 pass [measured] |

**The files in numbers** [measured on 2026-12-23 with `main` at `a946ce0b` merged in, `pnpm vitest run` on the 27 files]: 593 tests, 0 failures. 517 pass, 73 are `open VJ-n` tests that fail as `it.fails` expects, and 3 are the opt-in measurements below, skipped by default.

**Costly tests.** Two files do less unless `AUDIT_FULL=1` is set:

- `packages/judgment/src/aggregate-bounds.audit-a.test.ts`. By default it walks every pattern of 16 seat states over 3 seats and of 6 states over 5 seats, 23,744 patterns per rule, for all 6 decision rules and all 4 properties. With `AUDIT_FULL=1` it walks the 10 states over 5 seats, 208,192 patterns per rule: 62 s of processor time [measured]. The default leaves out, on 5-seat panels only, the states where a seat's label and score disagree and the middle scores.
- `packages/judgment/src/checks/budget-time.audit-b.test.ts`. Its three measurements of processor time (VJ-15) run only with `AUDIT_FULL=1`, because a time limit is not stable across machines; `tests/ci-gated.test.ts` lists the file for that reason. Two are titled `open VJ-15: spending the whole check budget takes less than 5000 ms of processor time: ...`, one for each JSON shape. The third is a `holds:` test of the pattern engine against a limit of 20,000 ms. Measured with it on an Apple M1 Pro: 9,119 ms for the whole budget on 1 MiB of empty objects and 7,374 ms on empty arrays, both over the 5,000 ms the two tests ask for, and 924 ms for the pattern engine's worst shape.

## Property-based and exhaustive tests

| Subject | File | Kind | Size |
| --- | --- | --- | --- |
| Every coded check gives the same outcome twice | `checks/determinism.audit-b.test.ts` | generated inputs, one seed | One property for each of the 14 check kinds, 1,500 draws each, 21,000 draws in all; one more property of 3,000 lists of mixed checks |
| The pattern engine against `RegExp` | `checks/safe-regex.audit-b.test.ts` | generated patterns | 6,000 |
| The JSON Schema subset against Ajv 2020-12 | `checks/json-schema.audit-b.test.ts` | generated schemas | 8,000 |
| Aggregation bounds and monotonicity | `aggregate-bounds.audit-a.test.ts` | exhaustive | 208,192 seat patterns per rule with `AUDIT_FULL=1` |
| The prompt's data position | `prompt-escape.audit-a.test.ts` | generated hostile texts, fixed seeds | 1,500 draws over 288 combinations of template pair, MIME type, data cap, role, sampler and stride, all 288 reached; two more properties of 40 and 500 draws |
| Judge output parsers | `verdict-parse.audit-a.test.ts` | generated outputs, fixed seed | 3,000 draws in the generated property, beside the listed cases |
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

| Script | Listed | Do not apply | Run | Killed | Survived | Not run yet |
| --- | --- | --- | --- | --- | --- | --- |
| judgment | 128 | 14 | 114 | 113 | 1 | 0 |
| adjudicator | 80 | 4 | 33 | 33 | 0 | 43 |

[measured at `e562f1c4`, from the lines the scripts print; the adjudicator figures as of 00:01 on 2026-12-23 by the machine's clock]

**Why the adjudicator run is partial.** One adjudicator mutant took about 6 minutes, because two other sessions ran contract campaigns on the same machine (load average over 300 on 8 cores). Run so far, all killed: demo deliverable (2), key on takeover (2), seed for the role (4), drand (9 of 19), consent (11 of 14) and simchain adapter (5). The groups policy binding, no re-roll, appeal, cure, keys, record, decision and acceptance had not run. A figure on this page is a dated record: run the two commands above for the current one.

**The mutants that do not apply** [measured: each mutant's text was searched for in the source at `e562f1c4`]. A mutant names a piece of source text. When the source changes, the text is gone, the script prints "NOT APPLIED", and that defence is no longer measured. The script exits 1 for it, so the last full run that passed predates these changes.

| Script | Mutants whose text is gone |
| --- | --- |
| judgment | injection screen: override phrase pattern dropped; decoded runs not re-screened; party terms not screened. two-family rule: duplicate model IDs allowed. invalid verdict to abstain: schema failure accepted; policy rationale cap ignored; prose read as a pass. check order: panel runs after a required failure; checks run on normalized text. integer thresholds: null rate boundary exclusive. null and hidden checks: null tokens not null; regex uses search instead of full match. prompt placement: no datamarking. intake: agreed format not bound at intake |
| adjudicator | no re-roll: publication failure not caught. appeal: appeal panel uses the first-instance minValid. consent: offers accepted whatever their terms; it dodges the appeal of its own fallback decision |

This pull request repairs the intake mutant, which is then killed (2 tests fail) [measured]. The other 17 are being repaired and run; until then, nothing on this page says those 17 defences are under mutation.

**The one that survived.**

| Mutant | Why it survived | Fix, in this pull request |
| --- | --- | --- |
| seeded sampling: no head rows (`SAMPLE_HEAD = 0`) | The test compared the first `SAMPLE_HEAD` rows with themselves, so 0 rows passed | `sample.test.ts` now also compares the first 20 rows by number. Rerun: killed, 1 test fails [measured] |

It was a weak assertion, not a defect in the engine.

### What mutation does not measure here

- **The lists are hand-written.** They cover the defences their authors thought of. A defence with no mutant is not measured: the verdict desk (`verdict-desk.ts`), the checker and most of the coded checks' parsers have none.
- **A kill by any failing test counts.** The scripts do not say which test killed a mutant.
- **The review's findings were not found by mutation.** VJ-1, VJ-2 and VJ-3 are behaviours no listed mutant touches, and so is the cure path of VJ-22.

## What is not tested

- Anything in the Cloudflare Worker runtime: the tests run in Node.
- The engine against live models.
- Two processes on one store with real concurrency: the tests interleave promises in one process.
- The anvil tests were not run for this package.
- A stranger spending the judge calls that signed verdicts share ([`threat-model.md`](threat-model.md), TJ-6): the caps are read from the code, and no test runs the attack.
- The cure path of a deal on chain beyond one restart: a publish that fails from the service's side and lands at the store is argued in VJ-22, not tested.
