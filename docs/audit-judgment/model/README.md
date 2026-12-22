# Two small models of the verdict engine

This folder holds two TLA+ models and the script that checks them. They follow the conventions of [`formal/README.md`](../../../formal/README.md): a `Bug` constant that removes one guard at a time, a `broken/` config for each that must fail, and witnesses that must be reached. They live here, and not in `formal/`, because `formal/` models the commitment state machine and these model the off-chain service.

Labels: **measured** (produced by the named command), **documented** (stated in the doc cited), **inferred** (concluded from reading).

## Run it

```
docs/audit-judgment/model/check.sh              # every config and witness; exits 0 iff all meet expectations
docs/audit-judgment/model/check.sh VerdictDesk  # one model
docs/audit-judgment/model/check.sh broken/      # every deliberately broken variant
```

The script uses the same pinned TLA+ tools release as `formal/check.sh` and, when no working `java` is on `PATH` or in `JAVA_HOME`, the same pinned Eclipse Temurin JRE, both sha256-checked. They go to `.tools/` in this folder, which is gitignored. Logs go to `reports/formal-judgment/`. CI does not run this script; adding it to the workflow is a change to `.github/`, listed in the package's README.

## What each model is

| Model | The code it models | One instance is |
| --- | --- | --- |
| `VerdictDesk.tla` | `apps/adjudicator/src/verdict-desk.ts`: `post`, `#start`, `#judge`, `#keep`, `#row`, `read` | one set of signed terms the desk has accepted |
| `DecideOnce.tla` | `apps/adjudicator/src/service.ts`: `decideTask`, `#restore`, `#heldDraft`, `#judge`, `#keep`, `#sign` | one commitment, role and attempt |

Both models are specs. The code is checked against them by reading (the mapping below) and by the tests [`invariants.md`](../invariants.md) names. Neither is code that runs anywhere.

**What is in both.** A durable store and the process's memory, kept apart. A crash that clears the memory at any step. A store write that fails, and one that lands while the process is told it failed. Judges that answer any outcome, and a different one each time they are asked.

**What is in neither.** Signatures, hashes, the seed chain, encryption, limits, time other than one deadline, the panel's inner working, and the chain. Each model has one process: two services that share a key are outside it (known issue KJ-3).

## The properties

### VerdictDesk (three pieces of work, three attempts, up to two restarts)

| Property | Kind | In words |
| --- | --- | --- |
| `OnePerAttempt` | invariant | A reader never sees two verdicts for one attempt |
| `OnePerWork` | invariant | A reader never sees two verdicts for one piece of work, so never both outcomes for it |
| `AcceptIsLast` | invariant | Nothing a reader sees follows an accept |
| `AttemptsBound` | invariant | No more attempts are decided than the terms allow |
| `ShownIsStored` | invariant | A reader is shown only what the store holds |
| `NoPanelAfterStored` | step property | A judging starts only for the next attempt and for work the store holds no verdict for |
| `TypeOK` | invariant | The variables keep their shapes |

### DecideOnce (up to three restarts)

| Property | Kind | In words |
| --- | --- | --- |
| `OneRecord` | invariant | At most one record is published for the stage |
| `OneDecision` | invariant | At most one decision is signed for the stage: never an accept and a reject |
| `SignedIsPublished` | invariant | A Decision is signed only for the published record |
| `PublishedIsKept` | invariant | A published record is in the store |
| `HeldRejectWaits` | invariant | A reject is not signed before its hold ends |
| `NoPanelAfterKept` | step property | The judges are not asked again once a result is in the store |
| `TypeOK` | invariant | The variables keep their shapes |

## The broken variants

Each removes one guard, or adds one outside event, and TLC must report the named invariant violated.

| Config | What is removed or added | Fails |
| --- | --- | --- |
| `VerdictDesk/broken/serve-unsaved` | `read` shows a row the store has not confirmed | `ShownIsStored` |
| `VerdictDesk/broken/serve-unsaved-two-outcomes` | the same, followed through a restart | `OnePerAttempt` |
| `VerdictDesk/broken/blind-keep` | two judgings at once, and the row's length is not compared before a verdict is added | `OnePerAttempt` |
| `VerdictDesk/broken/rejudge-decided` | work that has a verdict is judged again | `OnePerWork` |
| `VerdictDesk/broken/work-after-accept` | an accept does not close the terms | `AcceptIsLast` |
| `VerdictDesk/broken/restore` | the store is set back to an earlier moment (known issue KJ-1) | `OnePerAttempt` |
| `DecideOnce/broken/publish-before-keep` | the record is published before the result is in the store | `OneRecord` |
| `DecideOnce/broken/publish-before-keep-signs-both` | the same, followed to the signature | `OneDecision` |
| `DecideOnce/broken/no-restore` | a kept result is not read back before the judges are asked | `OneRecord` |
| `DecideOnce/broken/sign-held-reject` | a reject is signed while its hold runs | `HeldRejectWaits` |
| `DecideOnce/broken/restore` | the store is set back to before the stage was judged (known issue KJ-1) | `OneDecision` |

The two `restore` configs are not defects in the code. They show the bound of a known issue: the properties hold only while the store is not set back.

## The witnesses

`reach.list` names invariants that say "this never happens". TLC must refute each one, which shows the model has the behaviour the properties are about, and states two limits in the open.

| Witness | What its refutation shows |
| --- | --- |
| `VerdictDesk NeverAskedTwice` | The judges can be asked twice about one attempt and one piece of work: after a restart or a stopped judging (crow#1365, known issue KJ-2) |
| `VerdictDesk NeverTwoSigned` | The key can sign two outcomes for one attempt and one piece of work. Only one is ever stored and shown; the other never leaves the process |
| `VerdictDesk NeverAcceptShown`, `NeverAllAttemptsShown` | Verdicts are reached, an accept among them, and every attempt can be used |
| `DecideOnce NeverAskedTwice` | The judges can be asked twice for one stage: a crash after they answer and before the result is in the store |
| `DecideOnce NeverSigned`, `NeverHeld` | A Decision is reached, and so is a published reject that waits for its hold |

## The run of record

Measured on 2026-12-22 at `e562f1c4`, with `docs/audit-judgment/model/check.sh`: 20 configs, 0 not as expected.

| Config | Result | Distinct states | Depth | Wall time |
| --- | --- | --- | --- | --- |
| `VerdictDesk/safety` | pass | 2,508,762 | 32 | 114 s |
| `VerdictDesk/broken/*` (6) | each bites | 25 to 2,189 | 4 to 10 | 1 to 2 s |
| `VerdictDesk/reach/*` (4) | each reached | 36 to 12,383 | 4 to 11 | 1 to 2 s |
| `DecideOnce/safety` | pass | 1,324 | 14 | 3 s |
| `DecideOnce/broken/*` (5) | each bites | 159 to 2,069 | 6 to 12 | 1 to 3 s |
| `DecideOnce/reach/*` (3) | each reached | 64 to 129 | 5 to 6 | 1 s |

The search is exhaustive within the constants each config names: every reachable state of that size was visited. It says nothing about more pieces of work, more attempts or more restarts than the config has.

## How the code maps to the models

| In the model | In the code |
| --- | --- |
| `stored` | the row `vd:<terms ID>` (`apps/demo-cloud/src/verdict-store.ts`), field `decided` |
| `unsaved` | `VerdictDesk.#unsaved` |
| `running` | `VerdictDesk.#running`, with the row the judging started from |
| `Flush` | `#row`: a request writes any unconfirmed row first, and is refused when the write fails |
| `JudgeDone` | `#judge` returning, then `#keep`: the length comparison at `verdict-desk.ts`, "`row.decided.length !== judgedFrom.decided.length`" |
| `Read` | `read`, which goes through `#row` before it answers a party |
| `durJudged`, `durDraft` | the rows `jd:` and the draft row of `JudgedStore` |
| `memJudged`, `memDraft` | `Adjudicator.#judged`, `Adjudicator.#drafts` |
| `Keep`, `Publish`, `Sign` | `#keep`, `publishRecord`, `#sign`, in the order `decideTask` calls them |
| `HoldEnds` | `holdUntil` (`packages/judgment/src/hold.ts`) |

**Where the models are simpler than the code [inferred].** A request that reads the row and then fails is modelled as the read alone. The desk's lock per terms is modelled by making each action one step. `DecideOnce` has one caller at a time; the service queues callers for one stage since finding VJ-1 was fixed.
