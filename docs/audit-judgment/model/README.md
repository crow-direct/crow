# Two small models of the verdict engine

This folder holds two TLA+ models and the script that checks them. They follow the conventions of [`formal/README.md`](../../../formal/README.md): a `Bug` constant that removes a guard or adds an outside event, `broken/` configs that must fail, and witnesses that must be reached. Five of the 12 properties, `TypeOK` aside, have no broken config that shows them failing; "Which properties a broken variant shows failing" lists them. They live here, and not in `formal/`, because `formal/` models the commitment state machine and these model the off-chain service.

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
| `DecideOnce.tla` | `apps/adjudicator/src/service.ts`: `decideTask` and `#decide`, `#restore`, `#heldDraft`, `#judge`, `#keep`, `#sign`. Not `#cure` | one commitment, role and attempt |

Both models are specs. The code is checked against them by reading (the mapping below) and by the tests [`invariants.md`](../invariants.md) names. Neither is code that runs anywhere.

**What is in both.** A durable store and the process's memory, kept apart. A crash that clears the memory at any step. A store write that fails, and one that lands while the process is told it failed. Judges that answer any outcome, and a different one each time they are asked.

**What is in neither.** Signatures, hashes, the seed chain, encryption, limits, time other than one deadline, the panel's inner working, and the chain. Each model has one process: two services that share a key are outside it (known issue KJ-3).

**The cure path is in neither.** When a delivery has a defect the seller may still cure, `decideTask` goes to `#cure`, which publishes a record with decision `cure` and holds it only in memory. Nothing stores that record first, so a restarted service publishes it again (finding VJ-22). `DecideOnce` has no step for it. Its properties `OneRecord` and `PublishedIsKept` are about judged results, the records whose decision is accept, reject or escalate, and they say nothing about cure notices [inferred from `#cure`; measured for the second publication: `apps/adjudicator/src/cure-republish.audit-d.test.ts`].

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

Each removes one guard, or adds one outside event, and TLC must report the named invariant violated. One, `blind-keep`, removes two guards at once.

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

### Which properties a broken variant shows failing

A property that passes the safety run, and that no broken config fails, is checked less than the others: a mistake in how it is written would go unseen. This table is from reading the two specs and the 11 configs [inferred]; no TLC run was made for it.

| Property | Broken configs that fail it | If none, why |
| --- | --- | --- |
| `VerdictDesk` `OnePerAttempt` | `serve-unsaved-two-outcomes`, `blind-keep`, `restore` | |
| `VerdictDesk` `OnePerWork` | `rejudge-decided` | |
| `VerdictDesk` `AcceptIsLast` | `work-after-accept` | |
| `VerdictDesk` `ShownIsStored` | `serve-unsaved` | |
| `VerdictDesk` `AttemptsBound` | none | No `Bug` value removes the attempt bound in `Ended`. The property restates that guard |
| `VerdictDesk` `NoPanelAfterStored` | none | It restates the guards of `PostWork`: a judging starts from the stored row, for work that row does not hold. `rejudge_decided` removes one of them, and its config names `OnePerWork` only |
| `DecideOnce` `OneRecord` | `publish-before-keep`, `no-restore` | |
| `DecideOnce` `OneDecision` | `publish-before-keep-signs-both`, `restore` | |
| `DecideOnce` `HeldRejectWaits` | `sign-held-reject` | |
| `DecideOnce` `SignedIsPublished` | none | It restates the guard of `Sign`, that the record in memory is marked published. No `Bug` value removes that guard |
| `DecideOnce` `PublishedIsKept` | none | `publish_before_keep` removes the guard it restates, and the two configs with that `Bug` value name `OneRecord` and `OneDecision`. No config names this property |
| `DecideOnce` `NoPanelAfterKept` | none | It restates the guards of `RunPanel`. `no_restore` removes them, and its config names `OneRecord` only |

`TypeOK` in each model checks the shapes of the variables and is not in this table. Of the 12 properties in it, 7 have a failing variant and 5 do not: `AttemptsBound`, `NoPanelAfterStored`, `SignedIsPublished`, `PublishedIsKept` and `NoPanelAfterKept`.

**The length comparison in `#keep` is dead in the model.** `#keep` drops a new verdict when the stored row grew while the judges read. With `Bug = "none"` the model runs one judging at a time, and nothing else changes the row while it runs, so the comparison `Len(base) # Len(r.from)` in `JudgeDone` is never true. `blind-keep` bites only because the one `Bug` value removes two guards: it lets two judgings run at once, and it removes the comparison. No variant removes the comparison alone, so the model does not show what the comparison protects by itself. In the code the comparison matters when something else writes the row during a judging, such as a second desk on the same store (finding VJ-21) [inferred].

## The witnesses

`reach.list` names invariants that say "this never happens". TLC must refute each one, which shows the model has the behaviour the properties are about, and states two limits in the open.

| Witness | What its refutation shows |
| --- | --- |
| `VerdictDesk NeverAskedTwice` | The judges can be asked twice about one attempt and one piece of work: after a restart or a stopped judging (crow#1365, known issue KJ-2). Since crow#1443 the code asks again only after a restart, or when the judging stopped before the answers were complete; the model still asks again after every stop |
| `VerdictDesk NeverTwoSigned` | The key can sign two outcomes for one attempt and one piece of work. Only one is ever stored and shown; the other never leaves the process |
| `VerdictDesk NeverAcceptShown`, `NeverAllAttemptsShown` | Verdicts are reached, an accept among them, and every attempt can be used |
| `DecideOnce NeverAskedTwice` | The judges can be asked twice for one stage: a crash after they answer and before the result is in the store |
| `DecideOnce NeverSigned`, `NeverHeld` | A Decision is reached, and so is a published reject that waits for its hold |

## The run of record

Measured on 2026-12-22 at `e562f1c4`, with `docs/audit-judgment/model/check.sh`: 20 configs, 0 not as expected. The specs have not changed since; crow#1441, crow#1443 and crow#1454 changed the code they model, and the mapping below says how.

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
| `running` | `VerdictDesk.#running`, with the row the judging started from. Since crow#1443 that row is `from` in `#start`: the stored row with its `judging` mark, or the row without the mark when the mark's write failed |
| `PostWork` | `#work`, then `#start`. The model's step writes nothing to the store. Since crow#1443 the code first writes the `judging` mark to the stored row |
| `Flush` | `#row`: a request writes any unconfirmed row first, and is refused when the write fails |
| `JudgeDone` | `#judge` returning, then `#keep`: the length comparison at `verdict-desk.ts`, "`row.decided.length !== judgedFrom.decided.length`". Since crow#1443 `#keep` also removes the `judging` mark from the row it writes |
| `JudgeStops` | `#judge` returning a text, or throwing: `#start` records the problem and uses no attempt |
| `Read` | `read`, which goes through `#row` before it answers a party |
| `durJudged`, `durDraft` | the rows `jd:` and the draft row of `JudgedStore` |
| `memJudged`, `memDraft` | `Adjudicator.#judged`, `Adjudicator.#drafts` |
| `Keep`, `Publish`, `Sign` | `#keep`, `publishRecord`, `#sign`, in the order `#decide` calls them. Since crow#1441 `decideTask` queues the calls for one stage in `#turns` and `#decide` does the work |
| `HoldEnds` | `holdUntil` (`packages/judgment/src/hold.ts`) |

**What the desk's code has that the model does not** [inferred from `verdict-desk.ts` at `a946ce0b`, and at `00d4ae77` for the last row].

| In the code | Since | What it does | In the model |
| --- | --- | --- | --- |
| The `judging` mark in the stored row (`VerdictRow.judging`) | crow#1443, merged | `#start` writes the work's hash to the row before the judges are asked. `#keep` removes it. `read` reports a mark with no judging in flight as a judging that did not finish | Not modelled. `stored` holds the decided work only, and no property depends on the mark. A failed write of the mark changes nothing: the judging goes on from the row without it |
| `#answered` | crow#1443, merged | The desk holds a judging's answers in memory. crow#1443 held them for one piece of work per set of terms, and the next row says what crow#1454 changed. When the same work returns for the same attempt, `#judge` signs from them and asks no judge | Not modelled. The model's judges answer anew, and may answer otherwise, each time they are asked. That is more behaviour than the code has, so the safety properties cover the code's case. The witness `NeverTwoSigned` still applies in part: a second signing from held answers has the same outcome, and its time and its sealed notes can differ |
| `alive` and `MAX_ANSWERS_HELD` | crow#1454, merged | `#keep` writes nothing once `alive()` says the desk's world was dropped. `#answered` holds answers for up to 4 pieces of work per attempt | Not modelled. The model has one desk, so a dropped world's desk beside a new one is outside it (finding VJ-21, known issue KJ-3) |

**Where the models are simpler than the code [inferred].** A request that reads the row and then fails is modelled as the read alone. The desk's lock per terms is modelled by making each action one step. `DecideOnce` has one caller at a time; the service queues callers for one stage since finding VJ-1 was fixed. `DecideOnce` has no cure path (finding VJ-22).
