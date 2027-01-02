# Test quality of the verdict engine

**Every mutant in both scripts has run. At `e562f1c4`, 18 of the 208 no longer applied to the source, 1 judgment mutant and 3 adjudicator mutants survived, and the rest were killed. With the repairs and the five tests added since, all 128 judgment mutants and all 80 adjudicator mutants are killed.** This page says what tests exist, what the review of 2026-12-22 added, what the two mutation scripts measure, and what they do not.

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

Four passes wrote 26 test files, named `*.audit-a.test.ts` to `*.audit-d.test.ts`, beside the code they test. After the independent review of this package, one more file came, `apps/adjudicator/src/cure-republish.audit-d.test.ts` (VJ-22), with the `open` tests of VJ-23 and VJ-24; the tests of VJ-15 and VJ-19 were rewritten to assert the safe behaviour with `it.fails`. On 2026-12-23 the tests of VJ-25 and VJ-26 were added to `packages/judgment/src/screen-gaps.audit-a.test.ts`. The fix for VJ-19, which moves the default policy to agg-10, changed its test to a plain test, `under the default policy a seat that goes from fail to silent never raises the decision`, and added two tests titled `kept as released (VJ-19): ...` that pin the accept a deal bound to agg-6 or agg-7 still gets. Two kinds of test are in the 27 files:

- **`holds: ...`** pins a property the pass confirmed. [`invariants.md`](invariants.md) maps each property to its file.
- **`open VJ-n: ...`** is written with `it.fails`. It asserts the safe behaviour for an open finding of [`known-issues.md`](known-issues.md), so it fails today, which `it.fails` reports as a pass. When someone fixes the finding the suite turns red at that test, and the fix changes it to a plain test. The two tests of VJ-15 measure processor time, so they are written with `it.skipIf(!FULL).fails` and run only with `AUDIT_FULL=1`.

**Two released fixes closed `open VJ-n` tests,** and each changed those tests from `it.fails` to `it` in its own pull request [measured: 73 tests failed as expected before the two merged and 59 after, at `7c5ef7a8`].

- **crow#1459** changed the five deal-level tests of VJ-11 in `packages/judgment/src/screen-gaps.audit-a.test.ts`, now titled `a deal that requires hidden_characters_max with every maximum 0 rejects a delivery that carries ...`. The five titled `open VJ-11: ... counts toward the hidden-character classes that hidden_characters_max bounds` call `countHidden` directly, so they stay open. So do the other `open VJ-11` tests in that file.
- **crow#1460** changed nine of the ten `open VJ-14` tests in `packages/judgment/src/checks/parser-differentials.audit-b.test.ts`. The tenth, `open VJ-14: uniqueItems does not call 0.1 and 0.10000000000000001 the same item`, stays open: decimals are a documented limit ([`known-issues.md`](known-issues.md), VJ-14). So does the `open VJ-14` test of keyword order in `checks/determinism.audit-b.test.ts`.

A fixed finding has its tests in the fix's own pull request, written to fail before the fix and pass after it. The first eight pull requests in this table are merged, and five of them are in the signed release `certified-2026-12-23-7c5ef7a`. The "after" figures of those eight are of `main` at `7c5ef7a8` [measured on 2026-12-23]. The last row is crow#1478, the fix for VJ-19, which takes effect only when the operators are deployed:

| Finding | Pull request | Test file | Before the fix | After |
| --- | --- | --- | --- | --- |
| VJ-1 | crow#1441 | `apps/adjudicator/src/one-turn.test.ts` | 4 of 5 fail | 5 pass [measured] |
| VJ-4, VJ-5, VJ-6 | crow#1443 | `apps/adjudicator/src/verdict-desk-stops.test.ts` | 4 of 6 fail | 6 pass [measured] |
| VJ-20, VJ-21 | crow#1454 | `apps/adjudicator/src/verdict-desk-stops.test.ts` | 2 of 9 fail | 9 pass [measured] |
| VJ-2 | crow#1444, released | `packages/judgment/src/checks/csv-ragged.test.ts` | 3 of 6 fail with `csv.ts` of the commit before the fix [measured at `7c5ef7a8`] | 6 pass |
| VJ-3 | crow#1448, released | `packages/judgment/src/checks/json-repeated-key.test.ts` | the file did not load: the reader it tests did not exist; the review's 5 tests of the same behaviour failed [measured in crow#1448] | 18 pass |
| VJ-17 | crow#1447, released | `tools/verdict/retry-after.test.ts` | 7 of 14 fail with `cli.ts` of the commit before the fix [measured at `7c5ef7a8`] | 14 pass |
| VJ-11(a), for the check `hidden_characters_max` only | crow#1459, released | `packages/judgment/src/checks/hidden-count.test.ts` | 14 of 22 fail [measured in crow#1459] | 22 pass |
| VJ-14(a) and (b) | crow#1460, released | `packages/judgment/src/checks/exact-readings.test.ts` | 21 of its first 41 fail [measured in crow#1460]; the review of the fix added the rest | 52 pass |
| VJ-19 | crow#1478; takes effect at an operator deploy | `packages/judgment/src/one-judge.audit-a.test.ts`, `under the default policy a seat that goes from fail to silent never raises the decision`; `apps/adjudicator/src/bound-policy.test.ts`, `the default binds agg-10, ...` | the first fails as a plain test on the default before the change, agg-7: an accept where the fail gives an escalation [measured in crow#1478] | both pass |

**The files in numbers** [measured on 2026-12-23 on `main` at `7c5ef7a8`, `pnpm vitest run` on the 27 files]: 593 tests, 0 failures. 531 pass, 59 are `open VJ-n` tests that fail as `it.fails` expects, and 3 are the opt-in measurements below, skipped by default. With the 18 tests added for VJ-25 and VJ-26: 611 tests, of which 542 pass and 66 fail as expected [measured the same way on that change]. With crow#1478: 617 tests, of which 549 pass, 65 fail as expected and 3 are skipped [measured on 2027-01-02, with `main` at `5825d5f8` merged in]. The 6 new tests are the two `kept as released (VJ-19)` tests and four walks that compare agg-10 with agg-7 and agg-8 on every seat pattern, and the VJ-19 test moved from the tests that fail as expected to the tests that pass.

**Costly tests.** Two files do less unless `AUDIT_FULL=1` is set:

- `packages/judgment/src/aggregate-bounds.audit-a.test.ts`. By default it walks every pattern of 16 seat states over 3 seats and of 6 states over 5 seats, 23,744 patterns per rule, for all 6 decision rules and all 4 properties. With `AUDIT_FULL=1` it walks the 10 states over 5 seats, 208,192 patterns per rule: 62 s of processor time [measured]. The default leaves out, on 5-seat panels only, the states where a seat's label and score disagree and the middle scores.
- `packages/judgment/src/checks/budget-time.audit-b.test.ts`. Its three measurements of processor time (VJ-15) run only with `AUDIT_FULL=1`, because a time limit is not stable across machines; `tests/ci-gated.test.ts` lists the file for that reason. Two are titled `open VJ-15: spending the whole check budget takes less than 5000 ms of processor time: ...`, one for each JSON shape. The third is a `holds:` test of the pattern engine against a limit of 20,000 ms. Measured with it on an Apple M1 Pro: 9,119 ms for the whole budget on 1 MiB of empty objects and 7,374 ms on empty arrays, both over the 5,000 ms the two tests ask for, and 924 ms for the pattern engine's worst shape.

## A test that failed by chance, and its fix (crow#1480)

On 2026-12-23 the merge queue dropped crow#1459 because `examples/marker-files.test.ts` failed. The failure had no part in that fix, and it was not a defect in the engine.

- **The cause.** `examples/marker-kit.ts` is a test helper that looks for a planted marker in what a tool prints. It searched for the letters `ZQX` anywhere in the output. `verdict.mjs` prints a random 43-character key on an honest run, and in the failed run that key held those three letters [measured: the failing line of the queue's log]. 419 of 3,000,000 random keys hold them, about 1 run in 7,200 [measured].
- **The fix.** crow#1480, merged as `75346a22`. The helper now takes `ZQX` as the marker only in a run of fewer than 16 key characters, so a random key that holds the letters is not the marker. 3 of the 10 tests in `examples/marker-kit.test.ts` fail with the old helper, and 10 pass [measured]. It changes a test helper only: the 12 signed bundles have the same bytes before and after [measured].
- **Not reproduced.** Six runs of `examples/marker-files.test.ts` before the fix all passed, three on `main` and three on `main` merged with crow#1459 [measured]. That fits a failure of this rate; the failed run itself was not seen again.


## A test that failed under load, and what was done (crow#1483, crow#1482)

After the release `packages/judgment/src/heap.test.ts` failed in 2 of the 12 CI runs whose tree held the repeated-key scan of crow#1448, and in 1 of 10 local runs at `7c5ef7a8`; it passed 10 of 10 at `2efd2202`, before the release [measured on 2026-12-23]. This one was a real change in the engine, not chance: [`known-issues.md`](known-issues.md), VJ-29, has the measurements.

- **The cause.** The test judges 17 deliveries at a 64 MB, a 128 MB and a 512 MB heap, each in a child process, and ran the 17 of one heap size at once. Since crow#1448 the deepest JSON case needs 61 MB of the 64 MB. Alone, one process at a time, that case passed 40 of 40 at 64 MB, so the failure needed the other children running beside it [the 40 runs are measured; the link to load is inferred].
- **The test.** crow#1483, merged as `e179b95b`: the children run one after another. What the test asserts, its cases and its three heap sizes are unchanged. At `7c5ef7a8` plus that change, 24 of 24 runs passed, and 7 of 7 more passed while 8 busy processes ran on an 8-core machine [measured]. One further run is left out of the 24: the machine went to sleep during it. The file takes 31 to 56 s that way, against 11 to 13 s before [measured locally]. It changes no signed download [measured].
- **The engine.** crow#1482, open: the fix for the memory itself, with a test that runs the scan at a 24 MB heap. It waits for a signed release. Until it merges the case keeps a margin of 3 MB at 64 MB.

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

Run from 2026-12-22 to 2026-12-23 at `e562f1c4`, each script in a checkout of its own, with `VITEST_MAX_WORKERS=2`:

```
VITEST_MAX_WORKERS=2 node packages/judgment/scripts/mutants.mjs
VITEST_MAX_WORKERS=2 node apps/adjudicator/scripts/mutants.mjs
```

Every mutant in both lists has run [measured, from the lines the scripts print and from the reruns below].

| Script | Listed | Applied at `e562f1c4` | Killed there | Survived there | With the repairs and the tests added since |
| --- | --- | --- | --- | --- | --- |
| judgment | 128 | 114 | 113 | 1 | 128 of 128 killed |
| adjudicator | 80 | 76 | 73 | 3 | 80 of 80 killed |

**The figures are put together from several runs, not one.** The machine was shared with other test campaigns (load average 140 to 370 on 8 cores), so the lists ran in pieces over three checkouts, and each repaired or surviving mutant was rerun alone after its fix. Run the two commands above on a quiet machine for one figure from one run.

**Two tests in the adjudicator folder fail from load alone,** and the script counts any failing test as a kill: `attack.files-list-timeout-wipes-progress` asserts a count after a 60 ms wall-clock wait, and `attack.files-evict-progress` has a 60 s limit, both in `files-lane.redteam.test.ts`. One of them failed in 8 of the 14 policy-binding runs [measured]. So the 24 adjudicator kills that rested on one or two failed tests were rerun with the failing tests recorded: 21 had a failing test other than those two, and 3 had no failing test at all. Those 3 are the adjudicator survivors below. The judgment figures are not affected: those mutants run the judgment package's tests.

**The figures predate the release.** The two scripts were not run again after the five released fixes changed the coded checks and the checker. Every mutant still names text that is in the source at `7c5ef7a8`: 128 of 128 and 80 of 80 [measured on 2026-12-23: each mutant's text searched for in the source]. Whether each is still killed there is not measured.

### The 18 mutants that had stopped applying

A mutant names a piece of source text. When the source changes, the text is gone, the script prints "NOT APPLIED", and that defence is no longer measured. At `e562f1c4`, 14 judgment mutants and 4 adjudicator mutants were in that state [measured: each mutant's text searched for in the source]. The script exits 1 for them, so the last full run that passed predates those changes.

All 18 are repaired: each names today's text and removes the same defence its description names. None was deleted. Each was then run once [measured]:

| Mutant | Where the defence is now | Result |
| --- | --- | --- |
| injection screen: override phrase pattern dropped | `screen.ts`, the strong `override` entry | killed, 29 tests fail |
| injection screen: decoded runs not re-screened | `screen.ts`, `scanView` on decoded text | killed, 6 |
| injection screen: party terms not screened | `pipeline.ts`, `screener.screenTerms` | killed, 1 |
| two-family rule: duplicate model IDs allowed | `pipeline.ts`, `resolveSeats` | killed, 4 |
| invalid verdict to abstain: schema failure accepted | `verdict.ts` | killed, 49 |
| invalid verdict to abstain: policy rationale cap ignored | `verdict.ts`: over the cap is now cut to the cap, not an abstention (ADR-0049) | killed, 11 |
| invalid verdict to abstain: prose read as a pass | `verdict.ts` | killed, 10 |
| check order: panel runs after a required failure | `pipeline.ts`, after `stageOne` | killed, 17 |
| check order: checks run on normalized text | `pipeline.ts`, `stageOne` | killed, 5 |
| integer thresholds: null rate boundary exclusive | `checks/index.ts` | killed, 25 |
| null and hidden checks: null tokens not null | `checks/index.ts` | killed, 14 |
| null and hidden checks: regex uses search instead of full match | `checks/safe-regex.ts`, `countsAsMatch` | killed, 8 |
| prompt placement: no datamarking | `prompt.ts` | killed, 13 |
| intake: agreed format not bound at intake | `intake.ts`, `refuseMime` | killed, 2 |
| no re-roll: publication failure not caught | `service.ts`, `decideTask` | killed, 2; one of the two is a timing test that failed under the machine's load, so the kill rests on one test [inferred] |
| appeal: appeal panel uses the first-instance minValid | `policy.ts`, `roleNumbers` | killed, 3 |
| consent: offers accepted whatever their terms | `service.ts`, `#offerProblem` | killed |
| consent: it dodges the appeal of its own fallback decision | `service.ts`, `#preflight` | survived: 627 tests passed. Killed after the test below was added in crow#1461, 1 test fails |

### The five that survived, and what was done

| Mutant | Why it survived | Fix |
| --- | --- | --- |
| seeded sampling: no head rows (`SAMPLE_HEAD = 0`) | The test compared the first `SAMPLE_HEAD` rows with themselves, so 0 rows passed | crow#1451: `sample.test.ts` also compares the first 20 rows by number. Rerun: killed, 1 test fails [measured] |
| consent: it dodges the appeal of its own fallback decision | The one test of that clause was deleted on 2026-12-10 with the party-appeal passes. The clause is still reached when a fallback escalates and the same adjudicator is the appeal adjudicator [inferred from `_sim.ts` and `simchain-adapter.ts`] | crow#1461: a test in `service.test.ts`, "as fallback and appeal adjudicator, it decides the appeal of its own escalation whatever its quote is now". Rerun: killed, 1 test fails [measured] |
| consent: fee token not checked | No test offered a deal whose fee is in another token than the adjudicator quotes | `service.test.ts`: "declines an offer whose fee is in another token than it quotes (T-211)". Rerun: killed, 1 test fails; by hand, the test fails with the mutant and passes without [measured] |
| drand: the service rounds without the beacon margin | Only an anvil test covered it, `drand-contract.redteam.test.ts`, which is skipped unless anvil is ready and the rules contract is built | `service.test.ts`: "counts its panel round with the beacon margin of the commitment's source, and waits for that round (ADR-0032)". Rerun: killed, 1 test fails; confirmed by hand [measured] |
| drand: the adapter drops the chain's beacon margin | The same anvil test | `simchain-adapter.test.ts`: "hands each source on with the chain's beacon margin, so a fallback's panel round is counted with it (ADR-0032)". Rerun: killed, 1 test fails; confirmed by hand [measured] |

None is a defect in the engine: each check is in the source. Two were weak or missing tests, one had no test, and two were covered only where the contracts are built.

**One more weak test, found while writing these and not fixed** [measured]. The rows "declines a task with a fee in another token before any judge is called" in `service.test.ts`, for the fallback and the appeal turn, pass with the fee-token check removed. The refusal that comes back is about the delivery's commitment ID, and the row's pattern `/fee/` matches the letters "fee" inside that hexadecimal ID. So the token check at those two turns is not tested. The smallest fix is to match the refusal's own words.

### What mutation does not measure here

- **The lists are hand-written.** They cover the defences their authors thought of. A defence with no mutant is not measured: the verdict desk (`verdict-desk.ts`), the checker and most of the coded checks' parsers have none.
- **A kill by any failing test counts.** The scripts do not say which test killed a mutant, so a test that fails from load is counted as a kill. The run of record above checks for that by hand; the scripts do not.
- **The review's findings were not found by mutation.** VJ-1, VJ-2 and VJ-3 are behaviours no listed mutant touches, and so is the cure path of VJ-22.

## What is not tested

- Anything in the Cloudflare Worker runtime: the tests run in Node.
- The engine against live models.
- Two processes on one store with real concurrency: the tests interleave promises in one process.
- The anvil tests were not run for this package.
- A stranger spending the judge calls that signed verdicts share ([`threat-model.md`](threat-model.md), TJ-6): the caps are read from the code, and no test runs the attack.
- The cure path of a deal on chain beyond one restart: a publish that fails from the service's side and lands at the store is argued in VJ-22, not tested.
