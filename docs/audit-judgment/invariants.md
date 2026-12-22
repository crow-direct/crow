# Invariants of the verdict engine

**Each property below is stated once, with the test or the model property that checks it and how far that check reaches.** A property is "exhaustive" when every case of a stated size was visited, "sampled" when generated inputs were tried, and "argued" when only reading supports it. Nothing here is a proof about the code: the models are specs, and the tests try inputs. One row, IJ-42, states a property that does not hold today, and IJ-1 and IJ-2 say where the cure notice falls outside them.

Labels: **measured** (produced by the named test or command), **documented** (stated in the doc cited), **inferred** (concluded from reading).

Test files named `*.audit-[a-d].test.ts` come from the review of 2026-12-22. In them a test titled `holds: ...` pins a property, and a test titled `open VJ-n: ...` is written with `it.fails`: it asserts the safe behaviour, fails today, and turns the suite red when the finding is fixed. Run one with `pnpm vitest run <file>`. Two files do less unless `AUDIT_FULL=1` is set ([`test-quality.md`](test-quality.md)).

## 1. One decision

| ID | Property | Checked by | Reach |
| --- | --- | --- | --- |
| IJ-1 | For one commitment, role and attempt, at most one judged record (a record whose decision is accept, reject or escalate) is published, and at most one `Decision` is signed: never an accept and a reject | `DecideOnce.tla`: `OneRecord`, `OneDecision`, `SignedIsPublished`; `apps/adjudicator/src/one-turn.test.ts` (crow#1441); `second-decision.audit-c.test.ts`, "holds: one service, one turn after another..." and "holds: a kept result is signed again by a restarted service..." | Model: exhaustive for one stage with up to 3 restarts and a failing store [measured]. Tests: the named cases. Holds only while the store is not set back and one service uses the key (KJ-1, KJ-3). It says nothing about cure notices. A cure notice is a record with decision `cure` that the service publishes before the judged record of the same attempt, and a restarted service publishes it again: VJ-22. The model leaves the cure path out |
| IJ-2 | A judged record is in the store before it is published, and published before a `Decision` is signed | `DecideOnce.tla`: `PublishedIsKept`, `SignedIsPublished`; `service.test.ts` and `judge-faults.test.ts` (a failed publish, a failed submit, a record that cannot be built) | Model: exhaustive as above, for the judged path only. No run shows either property failing: the broken variant `publish-before-keep` checks `OneRecord`, not `PublishedIsKept`, and no variant removes the guard `SignedIsPublished` restates ([`model/README.md`](model/README.md)). **It does not hold for a cure notice,** which is published and never stored first: VJ-22, `apps/adjudicator/src/cure-republish.audit-d.test.ts`, `open VJ-22: ...` |
| IJ-3 | The judges are not asked again once a result for the stage is in the store | `DecideOnce.tla`: `NoPanelAfterKept`; `judge-faults.test.ts`, "a record that cannot be built never runs the panel again" | Model: exhaustive. The property restates the guard of the model's `RunPanel` step, and no broken config names it. The witness `NeverAskedTwice` shows the limit: a crash after the answers and before the store asks them again |
| IJ-4 | A reject is not signed while its hold runs | `DecideOnce.tla`: `HeldRejectWaits`; `hold.test.ts`, `hold.redteam.test.ts` | Model: exhaustive. Tests: the named cases |
| IJ-5 | The service never judges one attempt for two deliveries or under two seeds | `service.ts`, the two `invalid_state` refusals in `decideTask`; `second-decision.audit-c.test.ts`, "holds: a judged attempt is never signed for another delivery" | Tested, not modelled |
| IJ-6 | Signed-verdict desk: a reader never sees two verdicts for one attempt, or for one piece of work | `VerdictDesk.tla`: `OnePerAttempt`, `OnePerWork`; `verdict-desk.redteam.test.ts`, "attack.signed-verdict.repeat" | Model: exhaustive for 3 pieces of work, 3 attempts and 2 restarts, 2,508,762 states [measured]. Holds while the store is not set back (KJ-1) and one desk writes to it (VJ-21, KJ-3) |
| IJ-7 | Desk: nothing a reader sees follows an accept, and no more attempts are decided than the terms allow | `VerdictDesk.tla`: `AcceptIsLast`, `AttemptsBound`; `verdict-desk.test.ts` | Model: exhaustive as above. `AcceptIsLast` has a broken variant. `AttemptsBound` has none, so only the tests show that it can fail |
| IJ-8 | Desk: a reader is shown only what the store holds; a verdict the store has not confirmed is never served | `VerdictDesk.tla`: `ShownIsStored`; `verdict-desk.test.ts`, "keeps a verdict it could not store to itself, and stores that one when it can" | Model: exhaustive as above |
| IJ-9 | Desk: only the seller's signature over the work starts a judging, and a copy of a judged post changes nothing | `verdict-desk-failure.audit-d.test.ts`, "holds: only the seller's signature puts work before the judges..." | Tested |

**What IJ-1 and IJ-6 do not say.** The key can sign two outcomes for one attempt when a judging is lost before its result is stored: the first never leaves the process (witness `NeverTwoSigned`). The properties are about what is published, signed as a `Decision` or shown to a reader.

## 2. The decision is bound

| ID | Property | Checked by | Reach |
| --- | --- | --- | --- |
| IJ-10 | A `Decision` signature verifies only under its chain, its contract and its domain version | `packages/core/src/decision-binding.audit-c.test.ts`; `second-decision.audit-c.test.ts`, "holds: the same two services under different contracts or chains sign digests the other deployment refuses" | Tested for three other domains |
| IJ-11 | The `Decision` digest changes when any of its 16 fields changes: commitment ID, attempt, delivery hash, adjudicator, role, outcome, seed, policy hash, registry hash, judgment record hash, `keyForBuyer`, appeal ground, the beacon (source, round, value, signature), `encryptedKeys`, the nonce and the expiry. A verdict's ID changes when any of its 10 fields changes: terms ID, acceptance ID, work ID, adjudicator, attempt, attempts, outcome, seed, record hash, `decidedAt`. The terms ID changes when any of its 12 fields changes: buyer, seller, adjudicator, deliverable hash, acceptance hash, policy hash, registry hash, attempts, `workBy`, the two encryption keys, the nonce | `decision-binding.audit-c.test.ts`, "holds: a change to ... changes the digest" (20 changes); `signed-verdict.audit-c.test.ts`, "holds: every field of the verdict message changes its ID" and "holds: every signed field of the terms changes the terms ID..." | Tested field by field [measured]. The field lists are the type lists in `packages/core/src/eip712.ts` and `signed-verdict.ts` |
| IJ-12 | The TypeScript encoding equals the contract's: the type strings of 16 types match `HoldbackTypes.sol`, and core's digest reproduces the vector `contracts/test/unit/Vectors.t.sol` pins | `decision-binding.audit-c.test.ts`; `packages/core` vector tests | TypeScript side only. No Solidity run was made for this package; the contracts' own package runs `Vectors.t.sol` |
| IJ-13 | A `Decision`, a signed verdict and a record signature are never accepted as each other | `decision-binding.audit-c.test.ts`; `signed-verdict.audit-c.test.ts` | Tested |
| IJ-14 | The record hash covers the record without three of its fields, `recordHash`, `signature` and `recordUri` (`recordHashOf` in `service.ts`): canonical JSON gives one value one serialisation, and two different values never share bytes | `packages/core` canonical tests; `decision-binding.audit-c.test.ts` | Sampled. `undefined`, NaN, lone surrogates and non-plain objects throw. Number forms collapse in `JSON.parse` before the encoder [measured]. A change to `recordUri` does not change the hash [inferred from `recordHashOf`] |
| IJ-15 | A signed verdict file verifies only if: both parties signed the terms; the named adjudicator signed the acceptance and the verdict; the seller signed the work; the three IDs chain; the record hashes to the signed hash; the outcome is the record's; the seed opens the commitment; the policy and the format are the terms' | `packages/core/src/signed-verdict.test.ts`; `signed-verdict.audit-c.test.ts` (29 tests); `tools/verdict/verdict.test.ts` | Tested for 14 kinds of change. The domain "Signed Verdict" names no chain, no contract and no service, so a file verifies wherever it is shown [measured: `signed-verdict.audit-c.test.ts`, "holds: the domain names no chain and no contract..."]. A re-encoded signature verifies too: VJ-24. What the check leaves to the reader is VJ-16 |
| IJ-16 | The seats in a signed verdict's record are the ones its seed draws from the registry the terms name | `packages/judgment/src/signed-verdict.ts`, `checkDraw`; `tools/verdict/check.audit-c.test.ts` | Tested. The tool checks it; `verifySignedVerdict` in core does not |

## 3. The panel is not steered

| ID | Property | Checked by | Reach |
| --- | --- | --- | --- |
| IJ-17 | The delivery appears only in the data position: every line between the delimiters carries the datamark, the boundary appears on the two delimiter lines only, and the system message holds none of the delivery | `packages/judgment/src/prompt-escape.audit-a.test.ts`; `prompt.test.ts`, `redteam.test.ts` | Sampled: 1,500 draws over 288 combinations of template pair, MIME type, data cap, role, sampler and stride (3 x 4 x 3 x 2 x 2 x 2), under a fixed seed. Each draw is one hostile text under one combination, and the run reaches all 288: about 5 texts for each, not 1,500 for each. Two more properties run 40 and 500 draws [measured: `prompt-escape.audit-a.test.ts`] |
| IJ-18 | Normalization creates no line break and no hidden character, and normalizing twice changes nothing | `prompt-escape.audit-a.test.ts`; `normalize.test.ts` | Exhaustive over code points for the first; sampled for the second |
| IJ-19 | A delivery or terms that carry the boundary are refused before any judge is called | `prompt-escape.audit-a.test.ts` | Tested |
| IJ-20 | Seats, criteria order, nonces and sample seeds depend only on the seed, the commitment ID and the registry; the family comes from the registry, whatever label a seat carries | `panel-seats.audit-a.test.ts`; `panel.test.ts` | Sampled: no nonce repeats over 300 seeds [measured] |
| IJ-21 | A later attempt's seed cannot be computed from an earlier one, and each seed opens the commitment made before the work | `verdict-desk.audit-c.test.ts`; `verdict-desk-failure.audit-d.test.ts` | Tested. Argued from the hash chain's direction. VJ-9 is its limit |
| IJ-22 | A fallback's or an appeal's seed comes from a drand round whose signature is verified before use | `apps/adjudicator/src/drand.test.ts`, `drand-contract.redteam.test.ts` | Tested, with the BLS check under mutation ([`test-quality.md`](test-quality.md)) |

## 4. Aggregation

| ID | Property | Checked by | Reach |
| --- | --- | --- | --- |
| IJ-23 | No accept without pass votes from two model families | `aggregate-bounds.audit-a.test.ts`; `aggregate.test.ts`; `agg-7.redteam.test.ts` | Exhaustive over 208,192 seat patterns per rule at the default numbers with `AUDIT_FULL=1`; 23,744 per rule by default [measured] |
| IJ-24 | No accept while any seat suspects injection or was voided by a filter | the same | Exhaustive as above |
| IJ-25 | Raising one valid seat from fail to pass never lowers the decision | the same | Exhaustive as above. It does not hold for a seat that goes from silent to pass: VJ-13 |
| IJ-26 | Adding one seat that returns nothing never turns a reject or an escalation into an accept | the same | Exhaustive as above. It is about a seat added to the panel. A seat that changes from fail to silent is IJ-42, which does not hold |
| IJ-27 | At first instance one seat cannot accept alone and cannot reject alone | `one-judge.audit-a.test.ts` | 24 kinds of answer under all 8 aggregation versions [measured] |
| IJ-28 | The arithmetic stays in exact integers | `aggregate-bounds.audit-a.test.ts` | Tested at the largest rubric terms over 1,000 seats |
| IJ-29 | A judge's answer counts only if it matches its policy's schema: 21 kinds of non-score abstain, no misspelt field reads as a pass, and a repeated decision key abstains | `verdict-parse.audit-a.test.ts`; `verdict.test.ts`, `coded.redteam.test.ts`, `cut.redteam.test.ts` | Sampled: over 3,000 generated outputs [measured] |
| IJ-30 | Provider failure alone never gives an accept or a reject | `verdict-desk-failure.audit-d.test.ts` (nine kinds of failure); `served-model.redteam.test.ts` | Tested on the desk, for failure with nothing beside it. Beside two passes, one seat's failure gives an accept under agg-7 (IJ-42) |
| IJ-42 | **Does not hold today.** A seat that goes from fail to silent never raises the decision | `packages/judgment/src/one-judge.audit-a.test.ts`: `open VJ-19: under the default policy a seat that goes from fail to silent never raises the decision`, written with `it.fails`; and "holds: under %s with pair 3 the same seat going from fail to silent does not raise the decision..." for agg-8, agg-9 and agg-10 | Tested for the seat patterns the file names, not walked over every pattern. Measured with one pass, one borderline pass (score 3) and a third seat. When the third seat fails, agg-7 to agg-10 all escalate. When it is silent (a provider error, a timeout or an abstention that fits the schema), agg-7, which the default policy binds, accepts: VJ-19. agg-8, agg-9 and agg-10 escalate [measured]. Not tested under agg-3 to agg-6, which a deal can still bind |

## 5. The coded checks

| ID | Property | Checked by | Reach |
| --- | --- | --- | --- |
| IJ-31 | Two runs of a check on the same bytes and terms give the same outcome, the same detail and the same units spent | `packages/judgment/src/checks/determinism.audit-b.test.ts` | Sampled: one property for each of the 14 check kinds, 1,500 draws each under one seed, 21,000 draws in all, with other runs in between. One more property runs 3,000 lists of mixed checks [measured: `checks/determinism.audit-b.test.ts`] |
| IJ-32 | The check budget is counted in steps, not time | `checks/budget-time.audit-b.test.ts`; `determinism.audit-b.test.ts` | Tested: a 300 ms busy wait changes nothing. How much time the whole budget takes is VJ-15, whose tests run only with `AUDIT_FULL=1` |
| IJ-33 | Every pattern from the terms is compiled by the safe engine, which answers as `RegExp` with the `u` flag or refuses | `checks/safe-regex.audit-b.test.ts`; `safe-regex.test.ts` | Sampled: 6,000 generated patterns; 38 unsupported spellings refused. No source file in the package builds a `RegExp` at run time [measured by search] |
| IJ-34 | The JSON Schema subset decides as Ajv 2020-12 does, and refuses every keyword outside it | `checks/json-schema.audit-b.test.ts` | Sampled: 8,000 generated schemas over all 21 supported keywords [measured] |
| IJ-35 | A check never passes because it was ignored: an unknown type fails, and a check `validateCheck` refuses never passes | `checks/hostile-terms.audit-b.test.ts`; `determinism.audit-b.test.ts` | Sampled. `validateCheck` does not refuse every malformed parameter: three check kinds pass with parameters of the wrong type, which the commitment schema refuses first (VJ-18) |
| IJ-36 | A required check that fails rejects; a check that ran out of budget escalates; all checks passing with an empty rubric accepts; anything else goes to the panel | `aggregate.test.ts`, `pipeline.test.ts`; the mutation group "check order" | Tested and under mutation |
| IJ-37 | Intake binds the bytes: the plaintext's SHA-256 is the one the seller signed, the MIME type is the agreed one, and the size is within the cap | `intake.test.ts`, `intake.audit-b.test.ts`; the mutation group "intake" | Tested and under mutation. Intake does not check the seller's signature. The service checks it before intake, in `#preflight` (`service.ts`), and the desk checks it in `#work` (`verifyVerdictWork`); IJ-9 has the desk's test |
| IJ-38 | A signature check passes only for the pinned key, the delivered text and that key's signature over exactly that text | `checks/signature.audit-b.test.ts` | Tested for Ed25519 and P-256. It binds the key and the bytes, not the deal, by design |

## 6. The buyer's checker

| ID | Property | Checked by | Reach |
| --- | --- | --- | --- |
| IJ-39 | An altered verdict is never saved, and the tool exits 1 | `tools/verdict/trust.audit-d.test.ts`, `robust.test.ts` | Tested on the built bundle |
| IJ-40 | Nothing is written outside the folder the user named, and the service's words reach the terminal without control characters | `trust.audit-d.test.ts` | Tested on the built bundle |
| IJ-41 | `check` without `--judge` does not report success | `trust.audit-d.test.ts`, `check.audit-c.test.ts` | Tested. `send`, `read` and `alone` do not have this property: VJ-16 |

## What is only argued

- **That the models match the code.** The mapping is in [`model/README.md`](model/README.md), and it is by reading.
- **That one Durable Object runs one turn at a time,** which is what kept VJ-1 from being reached before its fix [inferred].
- **That the commitment schema refuses malformed check definitions on every path into the adjudicator** (VJ-18) [inferred from two call sites].
- **That delivered content makes a provider block a prompt** (VJ-19) [inferred from `apps/adjudicator/src/providers/live.ts`]. The test scripts the provider's error; no live model was called.
- **That a real model keeps to the data position.** The tests show what the prompt contains, not what a model does with it.
